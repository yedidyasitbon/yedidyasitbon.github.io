#!/usr/bin/env python3
"""
Smart water heater: turns the boiler on via Tuya / Smart Life, for longer or shorter
depending on how much sun there was today.

Flow:
  1. Ask Open-Meteo how much solar radiation fell today at the home's location (up to now).
  2. Pick the heating duration from HEATING_TABLE.
  3. Wait until (READY_BY - duration), turn the switch on, wait, turn it off.

Only the Python standard library is used, so nothing has to be installed.

Environment variables (set as GitHub Secrets / Variables):
  TUYA_ACCESS_ID, TUYA_ACCESS_SECRET, TUYA_DEVICE_ID   (required unless DRY_RUN)
  TUYA_REGION     eu (default) | us | cn | in | weu | eus
  SWITCH_CODE     data point code of the switch (default: switch_1)
  HOME_LAT, HOME_LON  home location (required)
  READY_BY        time the water should be hot, HH:MM, Israel time (default 18:00)
  MODE            run (default) | dry-run | status | on | off
  OVERRIDE_MINUTES  force a duration (manual run), empty = automatic
"""

import hashlib
import hmac
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Jerusalem")

# ---------------------------------------------------------------------------
# Heating table: solar radiation collected today (kWh per m², horizontal) -> minutes.
# Tuned for a typical Israeli setup: 120-150 L tank, 2.5 kW element, 2 solar collectors.
# Reference: a clear winter day in Israel gives about 3-3.5, a clear summer day 7-8,
# a rainy day under 1.
# Edit these numbers after a week or two according to how the water feels.
# ---------------------------------------------------------------------------
HEATING_TABLE = [
    # (radiation at least, minutes)
    (4.5, 0),    # sunny day (most of the year) - the sun is enough
    (3.0, 20),   # clear winter day - a short top-up
    (2.0, 40),   # partly cloudy
    (1.0, 60),   # mostly cloudy
    (0.0, 90),   # rainy / overcast all day
]
MAX_MINUTES = 150  # safety cap

TUYA_HOSTS = {
    "eu": "https://openapi.tuyaeu.com",     # Central Europe (usual for Israel)
    "weu": "https://openapi-weaz.tuyaeu.com",
    "us": "https://openapi.tuyaus.com",
    "eus": "https://openapi-ueaz.tuyaus.com",
    "cn": "https://openapi.tuyacn.com",
    "in": "https://openapi.tuyain.com",
}


def log(msg):
    print(f"[{datetime.now(TZ):%H:%M:%S}] {msg}", flush=True)


def env(name, default=None, required=False):
    val = os.environ.get(name, "").strip()
    if not val:
        if required:
            sys.exit(f"Missing required setting: {name}")
        return default
    return val


# --------------------------------------------------------------------------- weather
def solar_today(lat, lon):
    """Return (radiation kWh/m² so far today, sunshine hours forecast for the whole day)."""
    q = urllib.parse.urlencode({
        "latitude": lat,
        "longitude": lon,
        "hourly": "shortwave_radiation",
        "daily": "sunshine_duration",
        "timezone": "Asia/Jerusalem",
        "forecast_days": 1,
    })
    with urllib.request.urlopen(f"https://api.open-meteo.com/v1/forecast?{q}", timeout=30) as r:
        data = json.load(r)

    now = datetime.now(TZ).replace(tzinfo=None)
    total_wh = 0.0
    for t, w in zip(data["hourly"]["time"], data["hourly"]["shortwave_radiation"]):
        # Each value is the mean W/m² over the hour that ENDS at t.
        if w is not None and datetime.fromisoformat(t) <= now:
            total_wh += w
    sunshine_h = (data["daily"]["sunshine_duration"][0] or 0) / 3600
    return total_wh / 1000, sunshine_h


def minutes_for(radiation):
    for threshold, minutes in HEATING_TABLE:
        if radiation >= threshold:
            return minutes
    return HEATING_TABLE[-1][1]


# --------------------------------------------------------------------------- tuya
class Tuya:
    def __init__(self, access_id, secret, region):
        self.id = access_id
        self.secret = secret.encode()
        self.host = TUYA_HOSTS.get(region, region)
        self.token = None

    def _request(self, method, path, body=None, auth=True):
        body_s = json.dumps(body) if body is not None else ""
        t = str(int(time.time() * 1000))
        nonce = uuid.uuid4().hex
        string_to_sign = "\n".join([
            method, hashlib.sha256(body_s.encode()).hexdigest(), "", path
        ])
        token = self.token if auth else ""
        sign = hmac.new(
            self.secret, (self.id + token + t + nonce + string_to_sign).encode(), hashlib.sha256
        ).hexdigest().upper()
        headers = {
            "client_id": self.id, "t": t, "nonce": nonce, "sign": sign,
            "sign_method": "HMAC-SHA256", "Content-Type": "application/json",
        }
        if auth:
            headers["access_token"] = token
        req = urllib.request.Request(
            self.host + path, data=body_s.encode() if body is not None else None,
            headers=headers, method=method,
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            res = json.load(r)
        if not res.get("success"):
            raise RuntimeError(f"Tuya error {res.get('code')}: {res.get('msg')}")
        return res["result"]

    def connect(self):
        self.token = self._request("GET", "/v1.0/token?grant_type=1", auth=False)["access_token"]

    def status(self, device):
        return self._request("GET", f"/v1.0/iot-03/devices/{device}/status")

    def send(self, device, commands):
        return self._request(
            "POST", f"/v1.0/iot-03/devices/{device}/commands", {"commands": commands}
        )

    def switch(self, device, code, on, retries=3):
        for attempt in range(1, retries + 1):
            try:
                self.connect()  # fresh token, the run can be long
                self.send(device, [{"code": code, "value": on}])
                log(f"Switch {'ON' if on else 'OFF'} - OK")
                return
            except Exception as e:  # noqa: BLE001
                log(f"Attempt {attempt} to switch {'ON' if on else 'OFF'} failed: {e}")
                time.sleep(20)
        raise RuntimeError("Could not control the switch")


# --------------------------------------------------------------------------- main
def main():
    mode = env("MODE", "run")
    dry = mode == "dry-run"

    tuya = device = None
    code = env("SWITCH_CODE", "switch_1")
    if not dry:
        tuya = Tuya(env("TUYA_ACCESS_ID", required=True), env("TUYA_ACCESS_SECRET", required=True),
                    env("TUYA_REGION", "eu"))
        device = env("TUYA_DEVICE_ID", required=True)

    if mode == "status":
        tuya.connect()
        log("Device data points (look for the switch code, usually switch_1):")
        for dp in tuya.status(device):
            print(f"   {dp['code']} = {dp['value']}")
        return
    if mode in ("on", "off"):
        tuya.switch(device, code, mode == "on")
        return

    override = env("OVERRIDE_MINUTES")
    if override is not None:
        minutes = int(override)
        log(f"Manual duration: {minutes} minutes")
    else:
        radiation, sunshine = solar_today(env("HOME_LAT", required=True),
                                          env("HOME_LON", required=True))
        minutes = minutes_for(radiation)
        log(f"Solar radiation today so far: {radiation:.2f} kWh/m²  "
            f"(sunshine for the day: {sunshine:.1f} h)")
        log(f"Recommended heating: {minutes} minutes")
    minutes = max(0, min(minutes, MAX_MINUTES))

    if minutes == 0:
        log("Enough sun today - the heater stays off.")
        return

    hh, mm = map(int, env("READY_BY", "18:00").split(":"))
    now = datetime.now(TZ)
    ready = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    start = ready - timedelta(minutes=minutes)
    wait = (start - now).total_seconds()
    if override is not None:
        wait = 0
        log("Manual run - turning on now.")
    elif wait > 0:
        log(f"Heater will turn on at {start:%H:%M} (ready by {ready:%H:%M}). Waiting...")
    else:
        wait = 0
        log("Start time already passed - turning on now.")
    if dry:
        log("DRY RUN - nothing was switched.")
        return

    time.sleep(wait)
    tuya.switch(device, code, True)
    try:
        time.sleep(minutes * 60)
    finally:
        tuya.switch(device, code, False)
    log("Done.")


if __name__ == "__main__":
    main()
