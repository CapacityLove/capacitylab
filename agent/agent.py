#!/usr/bin/env python3
"""Агент региона без Fly (AGENT_REGIONS): раз в пару секунд спрашивает Worker, нет ли задания,
и запускает генератор (generator/entrypoint.sh с capacitylab-engine из того же архива) в отдельном юните
systemd на прогон.

Юнит: временный пользователь (DynamicUser), свой /tmp, файловая система только для чтения, лимит
времени. Токен прогона попадает в юнит через EnvironmentFile (0600, читает systemd), а не через argv.
Идущие генераторы агент каждый раз берёт у systemd (юниты clab-gen-<id задания>), а не из памяти:
после перезапуска агента остановка прогона всё равно дойдёт до его генератора.
Настройки — /etc/capacitylab-agent.env: API_URL, AGENT_TOKEN (токен своего региона, см. README), AGENT_ID, REGION, SLOTS,
IDLE_POWEROFF_S — через сколько секунд без генераторов выключить машину (0 — не выключать). Выключенную
машину будит Worker через API облака, когда в регион приходит прогон (AGENT_VMS, src/yandex.ts).
Зависимостей нет: только стандартная библиотека Python 3.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

API_URL = os.environ["API_URL"].rstrip("/")
# Токен агента и токены прогонов ходят только по https.
if not API_URL.startswith("https://"):
    sys.exit("API_URL must be https://: the agent token and run tokens go there")
TOKEN = os.environ["AGENT_TOKEN"]
AGENT_ID = os.environ.get("AGENT_ID", "agent-1")
REGION = os.environ["REGION"]
SLOTS = int(os.environ.get("SLOTS", "1"))
RUN_DIR = "/run/capacitylab"
UNIT_PREFIX = "clab-gen-"
POLL_SECONDS = 2
IDLE_POWEROFF_S = int(os.environ.get("IDLE_POWEROFF_S", "0"))
BUNDLE_ROOT = "/opt/capacitylab"

# Окружение юнита генератора — ровно то, что шлёт Worker (src/agent.ts, AgentStart).
JOB_ENV = {"JOB_URL", "RESULT_URL", "RUN_TOKEN", "MAX_SECONDS"}
# Без пробелов, переводов строки, кавычек и обратной черты: у EnvironmentFile они значат своё.
ENV_VALUE = re.compile(r"[A-Za-z0-9._~:/?&=%+-]+")
JOB_ID = re.compile(r"[A-Za-z0-9-]{1,64}")

# Сети, куда генератору нельзя; движок не открывает их сам (generator/engine/internal/httpc/policy.go), это второй
# рубеж. 127.0.0.0/8 открыт: там резолвер systemd-resolved (127.0.0.53).
DENIED_NETS = ("10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 "
               "224.0.0.0/3 fc00::/7 fe80::/10 ff00::/8")

seen = set()  # задания, которые шли при прошлом опросе
finished = []  # задания, чей юнит закончился: сообщаются Worker при следующем опросе


def log(event, **fields):
    print(json.dumps({"event": event, **fields}), flush=True)


def running_jobs():
    """Задания, чьи юниты генератора сейчас идут: по systemd, не по памяти агента."""
    result = subprocess.run(
        ["systemctl", "list-units", "--type=service", "--state=active,activating,deactivating",
         "--no-legend", "--plain", UNIT_PREFIX + "*"],
        capture_output=True, text=True,
    )
    # Сбой systemctl — не «ничего не идёт»: иначе живые задания ушли бы как законченные и регион освободился.
    if result.returncode != 0:
        raise RuntimeError("systemctl list-units: " + result.stderr.strip()[:200])
    out = result.stdout
    return {line.split()[0][len(UNIT_PREFIX):-len(".service")] for line in out.splitlines() if line.strip()}


def request(path, data=None):
    # Свой User-Agent: Cloudflare отвечает 1010 на «Python-urllib».
    return urllib.request.Request(
        API_URL + path, data=data, method="POST" if data is not None else "GET",
        headers={"authorization": "Bearer " + TOKEN, "content-type": "application/json", "user-agent": "capacitylab-agent/1"},
    )


TAG = re.compile(r"^v\d{1,6}$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")


def bundle_dir(tag, sha256):
    """Каталог generator/ под тегом образа: скачивается с Worker один раз и дальше берётся из кэша.
    Архив сверяется с sha256, который Worker называет в задании (его знает деплой, а не R2), до распаковки.
    Кэш годен, только если в нём исполняемый capacitylab-engine (агент до задачи 14a распаковал его 0644,
    архив до неё был без движка): иначе каталог скачивается заново."""
    if not isinstance(tag, str) or not TAG.match(tag):
        raise ValueError(f"bad bundle tag {tag!r}")
    if not isinstance(sha256, str) or not SHA256.match(sha256):
        raise ValueError(f"bad bundle sha256 {sha256!r}")
    target = os.path.join(BUNDLE_ROOT, f"gen-{tag}")
    if os.path.isfile(os.path.join(target, "entrypoint.sh")) and os.access(os.path.join(target, "capacitylab-engine"), os.X_OK):
        return target
    shutil.rmtree(target, ignore_errors=True)
    work = tempfile.mkdtemp(dir=BUNDLE_ROOT)
    try:
        archive_path = os.path.join(work, "bundle.tgz")
        digest = hashlib.sha256()
        with urllib.request.urlopen(request("/agent/bundle/" + tag), timeout=60) as response, open(archive_path, "wb") as out:
            for chunk in iter(lambda: response.read(1 << 16), b""):
                digest.update(chunk)
                out.write(chunk)
        if digest.hexdigest() != sha256:
            raise ValueError(f"bundle {tag} sha256 {digest.hexdigest()} is not {sha256}")
        files = os.path.join(work, "files")
        with tarfile.open(archive_path, mode="r:gz") as archive:
            archive.extractall(files, filter="data")
        for root, dirs, names in os.walk(files):
            for name in dirs + names:
                executable = name in dirs or name.endswith(".sh") or name == "capacitylab-engine"
                os.chmod(os.path.join(root, name), 0o755 if executable else 0o644)
        os.chmod(files, 0o755)
        os.rename(files, target)
        log("bundle", tag=tag)
        return target
    finally:
        shutil.rmtree(work, ignore_errors=True)


def job_env(job):
    """Строки EnvironmentFile задания. Чужое имя (LD_PRELOAD), нехватка своего или негодное значение — отказ."""
    env = job["env"]
    if set(env) != JOB_ENV:
        raise ValueError(f"job env names {sorted(env)} are not {sorted(JOB_ENV)}")
    for name, value in env.items():
        # Само значение не называем: среди них токен прогона.
        if not isinstance(value, str) or not ENV_VALUE.fullmatch(value):
            raise ValueError(f"bad value of {name}")
    return "".join(f"{name}={value}\n" for name, value in env.items())


def start_job(job):
    if not isinstance(job["id"], str) or not JOB_ID.fullmatch(job["id"]):
        raise ValueError("bad job id")
    unit = UNIT_PREFIX + job["id"]
    try:
        env_text = job_env(job)
        limit = int(job["env"]["MAX_SECONDS"]) + 120
    except ValueError as error:
        log("job_refused", job=job["id"], error=str(error)[:300])
        finished.append(job["id"])
        return
    try:
        gen_dir = bundle_dir(job.get("bundle"), job.get("bundle_sha256"))
    except (urllib.error.URLError, TimeoutError, OSError, tarfile.TarError, ValueError) as error:
        # Без своей версии генератора задание не запускаем: прогон не стартует и закроется с возвратом.
        log("bundle_failed", job=job["id"], tag=job.get("bundle"), error=str(error)[:300])
        finished.append(job["id"])
        return
    os.makedirs(RUN_DIR, mode=0o700, exist_ok=True)
    env_file = os.path.join(RUN_DIR, unit + ".env")
    cmd = [
        # Type=exec: systemd-run возвращается после execve, когда EnvironmentFile уже прочитан и его можно удалить.
        "systemd-run", "--unit", unit, "--collect", "--quiet", "-p", "Type=exec",
        "-p", "DynamicUser=yes", "-p", "PrivateTmp=yes", "-p", "ProtectSystem=strict",
        "-p", "ProtectHome=yes", "-p", "NoNewPrivileges=yes", "-p", f"RuntimeMaxSec={limit}",
        "-p", f"EnvironmentFile={env_file}",
        # Движок держит соединение и сессию на файловый дескриптор: лимит как у машины Fly.
        "-p", "LimitNOFILE=1048576",
        # Разросшийся генератор убивает systemd, а не вся машина вместе с агентом.
        "-p", "MemoryMax=90%", "-p", "TasksMax=4096",
        "-p", f"IPAddressDeny={DENIED_NETS}",
        "/bin/sh", f"{gen_dir}/entrypoint.sh",
    ]
    fd = os.open(env_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(env_text)
        result = subprocess.run(cmd, capture_output=True, text=True)
    finally:
        # systemd прочитал файл при старте юнита (или старт не удался): токену на диске больше делать нечего.
        os.unlink(env_file)
    if result.returncode != 0:
        log("start_failed", job=job["id"], error=result.stderr.strip()[:300])
        finished.append(job["id"])
        return
    seen.add(job["id"])
    log("started", job=job["id"], unit=unit)


def poll():
    running = running_jobs()
    for job_id in seen - running:
        finished.append(job_id)
        log("finished", job=job_id)
    seen.clear()
    seen.update(running)
    body = {
        "agent_id": AGENT_ID, "region": REGION, "free": max(0, SLOTS - len(running)),
        "running": sorted(running), "finished": list(finished),
    }
    with urllib.request.urlopen(request("/agent/poll", json.dumps(body).encode()), timeout=15) as response:
        answer = json.load(response)
    finished.clear()
    claimed = bool(answer.get("start"))
    for job_id in answer.get("stop", []):
        if job_id in running:
            stopped = subprocess.run(["systemctl", "stop", UNIT_PREFIX + job_id], capture_output=True, text=True)
            # Не остановился — не сообщаем законченным: Worker спросит снова на следующем опросе.
            if stopped.returncode != 0:
                log("stop_failed", job=job_id, error=stopped.stderr.strip()[:300])
                continue
            seen.discard(job_id)
            finished.append(job_id)
            log("stopped", job=job_id)
    for job in answer.get("start", []):
        # Сбой одного задания не мешает остальным: невыданное агентом задание сервер закроет сам.
        try:
            start_job(job)
        except Exception as error:  # noqa: BLE001
            log("start_failed", job=job.get("id"), error=str(error)[:300])
    return claimed


def idle_poweroff(busy_at):
    """Простой дольше IDLE_POWEROFF_S и ни одного генератора по systemd — выключить машину (останов ВМ в облаке)."""
    if IDLE_POWEROFF_S <= 0 or time.monotonic() - busy_at < IDLE_POWEROFF_S:
        return False
    # Генераторы спрашиваем у systemd заново: опрос Worker мог упасть, а юнит при этом идти.
    if running_jobs():
        return False
    log("idle_poweroff", idle_s=IDLE_POWEROFF_S)
    subprocess.run(["systemctl", "poweroff"], check=False)
    return True


def main():
    # Генератор идёт от временного пользователя (DynamicUser): каталог с архивами должен быть ему виден.
    os.makedirs(BUNDLE_ROOT, exist_ok=True)
    os.chmod(BUNDLE_ROOT, 0o755)
    log("agent_up", agent=AGENT_ID, region=REGION, slots=SLOTS, idle_poweroff_s=IDLE_POWEROFF_S)
    busy_at = time.monotonic()  # после загрузки машина ждёт задание полный срок простоя
    while True:
        try:
            # Задание выдано (даже если генератор не запустился) или закончившиеся ещё не сообщены —
            # машина занята: Worker должен услышать о них до выключения.
            if poll() or finished:
                busy_at = time.monotonic()
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, RuntimeError) as error:
            log("poll_failed", error=str(error)[:300])
            # Без ответа Worker не знаем, не выдано ли задание: не выключаемся, пока связи нет.
            busy_at = time.monotonic()
        if seen:
            busy_at = time.monotonic()
        try:
            if idle_poweroff(busy_at):
                return 0
        except RuntimeError as error:
            log("idle_check_failed", error=str(error)[:300])
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
