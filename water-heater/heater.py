#!/usr/bin/env python3
"""
Smart water heater: turns the boiler on via Tuya / Smart Life, for longer or shorter
depending on how much sun there was today.

Flow:
  1. Ask Open-Meteo how many hours of sunshine there are today, sunrise to sunset.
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
  SOURCE          who asked (shown in the journal): auto | manual | web | siri

Every real run appends an entry to log.json, which the web app (index.html) shows.
"""

import hashlib
import hmac
import json
import os
import signal
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Jerusalem")

# ---------------------------------------------------------------------------
# Heating table: hours of sunshine today, sunrise to sunset -> minutes.
# Tuned for a small household (2 adults + baby), 120-150 L tank, 2.5 kW element.
# Reference: a clear winter day in Israel has ~9-10 h of sun, a clear summer day 12-13 h.
# ---------------------------------------------------------------------------
HEATING_TABLE = [
    # (sunshine hours at least, minutes)
    (6, 0),     # sunny day - the sun is enough
    (3, 30),    # partly cloudy
    (0, 60),    # cloudy / rainy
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
def sunshine_today(lat, lon):
    """Return (sunshine hours sunrise->sunset, of which already passed, sunset time).

    Open-Meteo gives seconds of sunshine for every hour. Hours that already passed
    are estimated from satellite/model data; the hours left until sunset are forecast.
    """
    q = urllib.parse.urlencode({
        "latitude": lat,
        "longitude": lon,
        "hourly": "sunshine_duration",
        "daily": "sunset",
        "timezone": "Asia/Jerusalem",
        "forecast_days": 1,
    })
    with urllib.request.urlopen(f"https://api.open-meteo.com/v1/forecast?{q}", timeout=30) as r:
        data = json.load(r)

    now = datetime.now(TZ).replace(tzinfo=None)
    total = so_far = 0.0
    for t, sec in zip(data["hourly"]["time"], data["hourly"]["sunshine_duration"]):
        if not sec:
            continue  # night hours are 0 anyway
        total += sec
        # Each value covers the hour that ENDS at t.
        if datetime.fromisoformat(t) <= now:
            so_far += sec
    sunset = datetime.fromisoformat(data["daily"]["sunset"][0])
    return total / 3600, so_far / 3600, sunset


def minutes_for(sun_hours):
    for threshold, minutes in HEATING_TABLE:
        if sun_hours >= threshold:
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


# --------------------------------------------------------------------------- journal
LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "log.json")
LOG_KEEP = 400  # entries


def write_log(entry):
    """Append one entry to log.json (read by the web app). Never raises."""
    try:
        try:
            with open(LOG_FILE, encoding="utf-8") as f:
                entries = json.load(f)
        except (FileNotFoundError, ValueError):
            entries = []
        entries.append(entry)
        with open(LOG_FILE, "w", encoding="utf-8") as f:
            json.dump(entries[-LOG_KEEP:], f, ensure_ascii=False, indent=1)
        log("Journal updated.")
    except Exception as e:  # noqa: BLE001
        log(f"Could not write journal: {e}")


def read_power(tuya, device):
    """Heater power in watts right now (None if the switch does not report it)."""
    try:
        for dp in tuya.status(device):
            if dp["code"] == "cur_power":
                return round(dp["value"] / 10)  # Tuya reports 0.1 W units
    except Exception as e:  # noqa: BLE001
        log(f"Could not read power: {e}")
    return None


def _terminate(*_):
    # GitHub sends SIGTERM when a run is cancelled: exit through the finally blocks
    # so the heater is switched off and the journal is written.
    raise SystemExit("cancelled")


# --------------------------------------------------------------------------- main
def main():
    signal.signal(signal.SIGTERM, _terminate)
    signal.signal(signal.SIGINT, _terminate)
    mode = env("MODE", "run")
    dry = mode == "dry-run"
    source = env("SOURCE") or ("auto" if env("GITHUB_EVENT_NAME") == "schedule" else "manual")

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

    now = datetime.now(TZ)
    entry = {"date": f"{now:%Y-%m-%d}", "time": f"{now:%H:%M}", "source": source,
             "kind": mode, "status": "error", "run": env("GITHUB_RUN_ID", "")}

    if mode in ("on", "off"):
        try:
            tuya.switch(device, code, mode == "on")
            entry["status"] = mode
        finally:
            write_log(entry)
        return

    override = env("OVERRIDE_MINUTES")
    if override is not None:
        minutes = int(override)
        entry["kind"] = "timer"
        log(f"Manual duration: {minutes} minutes")
    else:
        entry["kind"] = "auto"
        total, so_far, sunset = sunshine_today(env("HOME_LAT", required=True),
                                               env("HOME_LON", required=True))
        minutes = minutes_for(total)
        entry.update(sun_hours=round(total, 1), sun_forecast=round(total - so_far, 1),
                     sunset=f"{sunset:%H:%M}")
        log(f"Sunshine today until sunset ({sunset:%H:%M}): {total:.1f} h "
            f"({so_far:.1f} h already, {total - so_far:.1f} h forecast for the rest)")
        log(f"Recommended heating: {minutes} minutes")
    minutes = max(0, min(minutes, MAX_MINUTES))
    entry["minutes"] = minutes

    if minutes == 0:
        log("Enough sun today - the heater stays off.")
        if not dry:
            entry["status"] = "skipped"
            write_log(entry)
        return

    hh, mm = map(int, env("READY_BY", "18:00").split(":"))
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

    switched_on = False
    try:
        time.sleep(wait)
        tuya.switch(device, code, True)
        switched_on = True
        entry["on_at"] = f"{datetime.now(TZ):%H:%M}"
        time.sleep(15)
        entry["power_w"] = read_power(tuya, device)
        log(f"Heater power: {entry['power_w']} W")
        time.sleep(max(0, minutes * 60 - 15))
        entry["status"] = "done"
    except (SystemExit, KeyboardInterrupt):
        entry["status"] = "cancelled"
        log("Run was cancelled.")
    finally:
        try:
            if switched_on:
                tuya.switch(device, code, False)
                entry["off_at"] = f"{datetime.now(TZ):%H:%M}"
        except Exception:  # noqa: BLE001
            entry["status"] = "error"
            raise
        finally:
            write_log(entry)
    log("Done.")


if __name__ == "__main__":
    main()
