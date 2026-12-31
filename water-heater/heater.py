#!/usr/bin/env python3
"""
Smart water heater: turns the boiler on via Tuya / Smart Life, for longer or shorter
depending on how much sun there was today.

Flow:
  1. At 16:55 (65 min before READY_BY) ask Open-Meteo for today's sun and max temperature.
  2. Pick the heating duration from HEATING_TABLE (sun level x temperature level).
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
  CANDLE_MINUTES  candle lighting before sunset (default 20; Jerusalem 40, Haifa 30)
  SCHEDULE        which cron started the run (set by the workflow)
  SLOT            early | late | evening - set by the external trigger (cron-job.org)
  EVENING_END     the evening top-up ends at HH:MM (default 22:30)
  TEST_DATE       dry-run only: show the plan for another date (YYYY-MM-DD)
  SOURCE          who asked (shown in the journal): auto | manual | web | siri

Every real run appends an entry to log.json, which the web app (index.html) shows.
"""

import hashlib
import hmac
import json
import os
import signal
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Jerusalem")

# ---------------------------------------------------------------------------
# Heating table: sun level x temperature level -> minutes.
# Tuned for a small household (2 adults + baby), 120-150 L tank, 2.5 kW element.
#
# Sun = solar energy that reached the ground today, sunrise to sunset (kWh per m²).
#   It counts the strength of the sun, not only the hours: a sunny hour in December
#   gives about half of a sunny hour in June.
#   Israel reference: clear winter day ~3-3.5, clear spring/autumn day ~5-6,
#   clear summer day ~7.5-8, rainy winter day under 1.5.
# Temperature = today's maximum (°C). Cold days mean colder tap water entering the
#   tank and more heat lost from the collectors and the tank.
# ---------------------------------------------------------------------------
SUN_LEVELS = [(4.5, "high"), (2.5, "medium"), (0, "low")]     # kWh/m² at least
TEMP_LEVELS = [(24, "warm"), (16, "mild"), (-99, "cold")]     # max °C at least
# Each cell: (minutes before READY_BY, extra minutes in the evening, ending at EVENING_END).
# The evening top-up is for late showers (up to midnight); weekdays only.
HEATING_TABLE = {
    #            warm       mild       cold
    "high":   {"warm": (0, 0),   "mild": (0, 0),   "cold": (30, 15)},
    "medium": {"warm": (0, 0),   "mild": (45, 0),  "cold": (60, 30)},
    "low":    {"warm": (30, 15), "mild": (60, 30), "cold": (60, 30)},
}
LONGEST = max(m[0] for row in HEATING_TABLE.values() for m in row.values())
EVENING_END = "22:30"  # the evening top-up ends at this time (env EVENING_END overrides)
DECIDE_BEFORE_START = 5  # decide this many minutes before the earliest possible start
MAX_MINUTES = 150  # safety cap
POWER_SAMPLE_SEC = 300  # check the element's power this often while heating
SAFETY_MARGIN_SEC = 300  # the switch's own countdown turns it off this long after the planned end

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
def weather_today(lat, lon):
    """Today's sun and temperature at home, sunrise to sunset.

    Hours that already passed are estimated by Open-Meteo from satellite/model data;
    the hours left until sunset (mostly in summer) are forecast.
    """
    q = urllib.parse.urlencode({
        "latitude": lat,
        "longitude": lon,
        "hourly": "sunshine_duration,shortwave_radiation",
        "daily": "sunset,temperature_2m_max",
        "timezone": "Asia/Jerusalem",
        "forecast_days": 1,
    })
    with urllib.request.urlopen(f"https://api.open-meteo.com/v1/forecast?{q}", timeout=30) as r:
        data = json.load(r)

    now = datetime.now(TZ).replace(tzinfo=None)
    h = data["hourly"]
    sun = sun_left = rad = 0.0
    for t, sec, w in zip(h["time"], h["sunshine_duration"], h["shortwave_radiation"]):
        sun += sec or 0
        rad += w or 0  # mean W/m² over the hour -> Wh/m²
        # Each value covers the hour that ENDS at t.
        if datetime.fromisoformat(t) > now:
            sun_left += sec or 0
    return {
        "sun_hours": round(sun / 3600, 1),
        "sun_forecast": round(sun_left / 3600, 1),
        "radiation": round(rad / 1000, 2),
        "temp_max": round(data["daily"]["temperature_2m_max"][0], 1),
        "sunset": datetime.fromisoformat(data["daily"]["sunset"][0]).strftime("%H:%M"),
    }


def level(value, levels):
    for threshold, name in levels:
        if value >= threshold:
            return name
    return levels[-1][1]


def decide(w):
    sun = level(w["radiation"], SUN_LEVELS)
    temp = level(w["temp_max"], TEMP_LEVELS)
    return (sun, temp) + HEATING_TABLE[sun][temp]


# --------------------------------------------------------------------------- shabbat & holidays
ERE_DECIDE_BEFORE = 90  # Shabbat/holiday eve: decide this many minutes before candle lighting
ERE_END_BEFORE = 15     # ...and never heat later than this many minutes before candle lighting
EARLY_CRON = "7 9 * * *"  # must match the early schedule in the workflow


def hebcal_today(lat, lon, day):
    """Candle lighting / havdalah today and whether today is Shabbat or a Yom Tov (Israel)."""
    q = urllib.parse.urlencode({
        "v": 1, "cfg": "json", "maj": "on", "c": "on", "M": "on", "i": "on",
        "b": env("CANDLE_MINUTES", "20"), "geo": "pos", "latitude": lat, "longitude": lon,
        "tzid": "Asia/Jerusalem", "start": day.isoformat(), "end": day.isoformat(),
    })
    with urllib.request.urlopen(f"https://www.hebcal.com/hebcal?{q}", timeout=30) as r:
        items = json.load(r)["items"]
    out = {"candles": None, "havdalah": None, "holy": day.weekday() == 5, "name": ""}
    for it in items:
        if not it["date"].startswith(day.isoformat()):
            continue
        if it["category"] in ("candles", "havdalah"):
            out[it["category"]] = datetime.fromisoformat(it["date"]).astimezone(TZ)
        if it.get("yomtov"):
            out["holy"] = True
            out["name"] = it.get("hebrew") or it.get("title", "")
    return out


def plan_today(now, lat, lon):
    """What kind of day is today, and when to decide / heat.

    weekday : decide 65 min before READY_BY, heat so the water is ready by READY_BY
    erev    : Friday or holiday eve - decide 90 min before candle lighting, heat right away
    motzei  : end of Shabbat / holiday - decide at havdalah, heat right away
    holy    : Shabbat / holiday that continues into tomorrow - no heating at all
    """
    hh, mm = map(int, env("READY_BY", "18:00").split(":"))
    ready = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    try:
        h = hebcal_today(lat, lon, now.date())
    except Exception as e:  # noqa: BLE001
        # Fallback without holidays: Friday / Saturday from today's sunset.
        log(f"Hebcal unavailable ({e}) - using sunset for Friday/Saturday")
        sunset = datetime.combine(now.date(), datetime.strptime(
            weather_today(lat, lon)["sunset"], "%H:%M").time(), TZ)
        h = {"candles": None, "havdalah": None, "holy": now.weekday() == 5, "name": ""}
        if now.weekday() == 4:
            h["candles"] = sunset - timedelta(minutes=int(env("CANDLE_MINUTES", "20")))
        if now.weekday() == 5:
            h["havdalah"] = sunset + timedelta(minutes=40)
    if h["holy"] and h["havdalah"]:
        return {"type": "motzei", "decide_at": h["havdalah"], "limit": None, "ready": None, **h}
    if h["holy"]:
        return {"type": "holy", "decide_at": None, "limit": None, "ready": None, **h}
    if h["candles"]:
        return {"type": "erev", "decide_at": h["candles"] - timedelta(minutes=ERE_DECIDE_BEFORE),
                "limit": h["candles"] - timedelta(minutes=ERE_END_BEFORE), "ready": None, **h}
    return {"type": "weekday", "decide_at": ready - timedelta(minutes=LONGEST + DECIDE_BEFORE_START),
            "limit": None, "ready": ready, **h}


MAX_WAIT_HOURS = 4.5     # an automatic run never waits longer than this before deciding
MANUAL_CREDIT_HOURS = 3  # manual heating in the last N hours counts toward today's need


def latest_log():
    """The journal as it is on GitHub right now (manual runs may have added entries
    while this run was waiting); falls back to the local copy."""
    try:
        subprocess.run(["git", "fetch", "-q", "--depth=1", "origin", "HEAD"],
                       check=True, timeout=60, cwd=os.path.dirname(LOG_FILE))
        out = subprocess.run(["git", "show", "FETCH_HEAD:water-heater/log.json"], check=True,
                             capture_output=True, timeout=30, cwd=os.path.dirname(LOG_FILE))
        return json.loads(out.stdout)
    except Exception:  # noqa: BLE001
        try:
            with open(LOG_FILE, encoding="utf-8") as f:
                return json.load(f)
        except (FileNotFoundError, ValueError):
            return []


def recent_manual_minutes(now):
    """Minutes of manual heating (web / Siri) that ended within the last few hours today."""
    total = 0
    for e in latest_log():
        if e.get("source") == "auto" or e.get("date") != f"{now:%Y-%m-%d}" or not e.get("on_at"):
            continue
        if e.get("status") == "error" or not e.get("off_at"):
            continue
        on = datetime.combine(now.date(), datetime.strptime(e["on_at"], "%H:%M").time(), TZ)
        off = datetime.combine(now.date(), datetime.strptime(e["off_at"], "%H:%M").time(), TZ)
        if timedelta(0) <= now - off <= timedelta(hours=MANUAL_CREDIT_HOURS):
            total += max(0, int((off - on).total_seconds() // 60))
    return total


def already_decided_today(day):
    try:
        with open(LOG_FILE, encoding="utf-8") as f:
            # Only a run that finished its job counts; a cancelled or failed run does not.
            return any(e.get("source") == "auto" and e.get("date") == day
                       and e.get("kind", "auto") == "auto" and e.get("status") in ("done", "skipped", "holy") for e in json.load(f))
    except (FileNotFoundError, ValueError):
        return False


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


def _upsert(entries, entry):
    """Replace the entry of the same run (if any), else append."""
    run = entry.get("run")
    for i, e in enumerate(entries):
        if run and e.get("run") == run:
            entries[i] = dict(entry)
            return entries
    entries.append(dict(entry))
    return entries


def _save(entries):
    with open(LOG_FILE, "w", encoding="utf-8") as f:
        json.dump(entries[-LOG_KEEP:], f, ensure_ascii=False, indent=1)


def _git(*args, timeout=60):
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=timeout,
                          cwd=os.path.dirname(LOG_FILE))


def write_log(entry, publish=True):
    """Save this run's entry in log.json (read by the web app). Never raises.

    On GitHub the journal is also pushed right away, so the web app shows
    "heating now" while the heater is on, not only after the run ends.
    """
    try:
        try:
            with open(LOG_FILE, encoding="utf-8") as f:
                entries = json.load(f)
        except (FileNotFoundError, ValueError):
            entries = []
        _save(_upsert(entries, entry))
        log("Journal updated.")
    except Exception as e:  # noqa: BLE001
        log(f"Could not write journal: {e}")
        return
    if not (publish and env("GITHUB_ACTIONS")):
        return
    branch = env("GITHUB_REF_NAME", "main")
    for attempt in range(4):
        try:
            _git("fetch", "-q", "--depth=1", "origin", branch)
            remote = json.loads(_git("show", "FETCH_HEAD:water-heater/log.json").stdout)
            _git("reset", "-q", "--hard", "FETCH_HEAD")
            _save(_upsert(remote, entry))
            _git("add", "log.json")
            _git("-c", "user.name=water-heater-bot",
                 "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
                 "commit", "-qm", f"Water heater journal: {entry.get('date', '')}")
            _git("push", "-q", "origin", f"HEAD:{branch}")
            log("Journal published.")
            return
        except subprocess.CalledProcessError as e:
            if b"nothing to commit" in (e.stdout or b"") + (e.stderr or b""):
                return
            log(f"Publishing journal failed (attempt {attempt + 1}): {(e.stderr or b'').decode()[:200]}")
        except Exception as e:  # noqa: BLE001
            log(f"Publishing journal failed (attempt {attempt + 1}): {e}")
        time.sleep(5 * (attempt + 1))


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


EVENING_DECIDE_BEFORE = 5  # check manual heating this many minutes before the earliest start


def evening_plan(now, entry, dry):
    """Evening top-up: the minutes were chosen at the main decision (journal field
    "evening"). Returns (minutes, start) or (None, None) when there is nothing to do."""
    entry["kind"] = "evening"
    day = f"{now:%Y-%m-%d}"
    todays = [e for e in latest_log() if e.get("date") == day and e.get("source") == "auto"]
    if any(e.get("kind") == "evening" and e.get("status") in ("done", "skipped") for e in todays):
        log("Evening top-up was already handled today.")
        return None, None
    main_entry = next((e for e in reversed(todays) if e.get("kind", "auto") == "auto"
                       and e.get("status") in ("done", "skipped", "planned", "heating")), None)
    minutes = int((main_entry or {}).get("evening") or 0)
    if not minutes:
        log("No evening top-up today.")
        return None, None
    hh, mm = map(int, env("EVENING_END", EVENING_END).split(":"))
    end = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    decide_at = end - timedelta(minutes=minutes + EVENING_DECIDE_BEFORE)
    early = (decide_at - now).total_seconds()
    if early > MAX_WAIT_HOURS * 3600 and not dry:
        log(f"Evening top-up is at {decide_at:%H:%M}, too far away.")
        return None, None
    if early > 0 and not dry:
        log(f"Waiting until {decide_at:%H:%M} to check manual heating...")
        time.sleep(early)
        now = datetime.now(TZ)
        entry["time"] = f"{now:%H:%M}"
    log(f"Evening top-up planned: {minutes} minutes, until {end:%H:%M}")
    manual = recent_manual_minutes(now)
    if manual:
        log(f"Already heated manually for {manual} minutes in the last {MANUAL_CREDIT_HOURS} hours.")
        entry["manual_credit"] = manual
        minutes = max(0, minutes - manual)
    start = max(now, end - timedelta(minutes=minutes))
    minutes = min(minutes, max(0, int((end - start).total_seconds() // 60)))
    return minutes, start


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
    evening_run = override is None and env("SLOT") == "evening"
    if evening_run:
        minutes, start = evening_plan(now, entry, dry)
        if minutes is None:
            return
        if not dry:
            now = datetime.now(TZ)  # evening_plan may have waited until its decision time
        plan = None
    elif override is not None:
        minutes = int(override)
        entry["kind"] = "timer"
        log(f"Manual duration: {minutes} minutes")
    else:
        entry["kind"] = "auto"
        lat, lon = env("HOME_LAT", required=True), env("HOME_LON", required=True)
        if env("TEST_DATE") and dry:  # dry-run only: plan another date
            now = datetime.combine(datetime.fromisoformat(env("TEST_DATE")).date(),
                                   now.time(), TZ).replace(hour=9, minute=10)
        plan = plan_today(now, lat, lon)
        # Early run = GitHub's early cron, or the external trigger (cron-job.org) with slot=early.
        early_run = env("SCHEDULE") == EARLY_CRON or env("SLOT") == "early"
        log(f"Day type: {plan['type']} {plan['name']}".rstrip()
            + (f" | candles {plan['candles']:%H:%M}" if plan["candles"] else "")
            + (f" | havdalah {plan['havdalah']:%H:%M}" if plan["havdalah"] else ""))
        if source == "auto":
            if early_run and plan["type"] != "erev":
                log("Early run is only for Shabbat/holiday eve - nothing to do.")
                return
            if already_decided_today(f"{now:%Y-%m-%d}"):
                log("Today was already handled.")
                return
        entry.update(day_type=plan["type"])
        if plan["name"]:
            entry["holiday"] = plan["name"]
        if plan["type"] == "holy":
            log("Shabbat / holiday continues tomorrow - no heating today.")
            if not dry:
                entry.update(status="holy", minutes=0)
                write_log(entry)
            return
        early = (plan["decide_at"] - now).total_seconds()
        if source == "auto" and early > MAX_WAIT_HOURS * 3600 and not dry:
            # A GitHub job lives at most 6 hours. Leave the day to a later run
            # instead of being cut off while waiting.
            log(f"Decision is at {plan['decide_at']:%H:%M}, too far away - a later run will handle it.")
            return
        if early > 0 and not dry:
            log(f"Waiting until {plan['decide_at']:%H:%M} to decide...")
            time.sleep(early)
            now = datetime.now(TZ)
            entry["time"] = f"{now:%H:%M}"
        w = weather_today(lat, lon)
        sun, temp, minutes, evening = decide(w)
        if plan["type"] == "weekday" and evening:
            entry["evening"] = evening
            log(f"Evening top-up: {evening} minutes, until {env('EVENING_END', EVENING_END)}")
        manual = recent_manual_minutes(now) if minutes else 0
        if manual:
            log(f"Already heated manually for {manual} minutes in the last {MANUAL_CREDIT_HOURS} hours.")
            entry["manual_credit"] = manual
            minutes = max(0, minutes - manual)
        entry.update(w, sun_level=sun, temp_level=temp)
        log(f"Sun today: {w['radiation']} kWh/m² ({w['sun_hours']} h of sunshine, "
            f"{w['sun_forecast']} h of it still forecast before sunset at {w['sunset']}) -> {sun}")
        log(f"Max temperature today: {w['temp_max']}°C -> {temp}")
        log(f"Recommended heating: {minutes} minutes")
        if plan["limit"]:  # erev: must be off before candle lighting
            room = int((plan["limit"] - max(now, plan["decide_at"])).total_seconds() // 60)
            if room < minutes:
                log(f"Only {max(room, 0)} minutes left before Shabbat/holiday.")
                minutes = max(room, 0)
    minutes = max(0, min(minutes, MAX_MINUTES))
    entry["minutes"] = minutes

    if minutes == 0:
        log("No heating today.")
        if not dry:
            entry["status"] = "skipped"
            write_log(entry)
        return

    if evening_run:
        pass
    elif override is None and plan["type"] == "weekday":
        start = plan["ready"] - timedelta(minutes=minutes)
    else:
        start = now  # manual timer, Shabbat eve, or end of Shabbat: heat right away
    wait = (start - now).total_seconds()
    if wait > 0:
        log(f"Heater will turn on at {start:%H:%M}. Waiting...")
    else:
        wait = 0
        log("Turning on now.")
    if dry:
        log("DRY RUN - nothing was switched.")
        return
    if wait > 60:
        # Publish the decision now, so the web app shows "turns on at X" while waiting.
        entry.update(status="planned", starts=f"{start:%H:%M}",
                     until=f"{start + timedelta(minutes=minutes):%H:%M}")
        write_log(entry)
        entry.pop("starts")
        entry.pop("until")

    switched_on = False
    try:
        time.sleep(wait)
        tuya.switch(device, code, True)
        switched_on = True
        entry["on_at"] = f"{datetime.now(TZ):%H:%M}"
        # Safety net on the device itself: if this run dies (GitHub runner lost, etc.),
        # the switch still turns itself off a few minutes after the planned end.
        try:
            tuya.send(device, [{"code": env("COUNTDOWN_CODE", "countdown_1"),
                                "value": minutes * 60 + SAFETY_MARGIN_SEC}])
            log(f"Device safety timer set: off by itself after {minutes} min + {SAFETY_MARGIN_SEC // 60} min")
        except Exception as e:  # noqa: BLE001
            log(f"Could not set the device safety timer ({e}) - continuing")
        time.sleep(15)
        entry["power_w"] = read_power(tuya, device)
        if entry["power_w"] is not None and entry["power_w"] < 200:
            entry["cut_at"] = entry["on_at"]
            log("Element draws no power - the boiler's thermostat says the water is already hot")
        entry["status"] = "heating"
        entry["until"] = f"{datetime.now(TZ) + timedelta(seconds=minutes * 60 - 15):%H:%M}"
        write_log(entry)
        entry.pop("until")
        log(f"Heater power: {entry['power_w']} W")
        # Watch the power while heating: when the boiler's own thermostat is satisfied the
        # element stops drawing power although the switch is still on ("cut_at").
        end = time.time() + max(0, minutes * 60 - 15)
        while time.time() < end:
            time.sleep(min(POWER_SAMPLE_SEC, max(0, end - time.time())))
            if time.time() >= end - 30:
                break
            try:
                tuya.connect()
            except Exception:  # noqa: BLE001
                continue
            w = read_power(tuya, device)
            if w is not None and w < 200 and "cut_at" not in entry:
                entry["cut_at"] = f"{datetime.now(TZ):%H:%M}"
                log(f"Element stopped drawing power at {entry['cut_at']} (thermostat reached its temperature)")
            elif w is not None and w >= 200 and "cut_at" in entry and "resumed_at" not in entry:
                entry["resumed_at"] = f"{datetime.now(TZ):%H:%M}"
                log(f"Element resumed at {entry['resumed_at']}")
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
