#!/usr/bin/env python3
"""Pan/tilt for the dashboard: a small HTTP API in front of the cameras' ONVIF PTZ service.
go2rtc only relays video, so camera control goes through here; nginx proxies /api/ptz/ to it.

  GET  /api/ptz/<cam>          {"presets": [{"token": "1", "name": "Cửa"}]}  (404: no PTZ)
  POST /api/ptz/<cam>/move     {"x": -1..1, "y": -1..1}  pan/tilt at that speed
  POST /api/ptz/<cam>/stop
  POST /api/ptz/<cam>/preset   {"token": "1"}

A move lasts MOVE_SECONDS unless repeated: the dashboard resends it while the button is held,
so a lost "stop" (closed tab, dropped Wi-Fi) never leaves a camera turning.

Cameras come from cameras.json (PTZ_CONFIG): {"<dashboard camera id>": {"onvif": URL, "port": N}}.
${VAR} in a URL is taken from the environment, and the URL's user/password are percent-decoded,
the same way go2rtc reads rtsp://${TAPO_USER}:${TAPO_PASS}@... Standard library only.
"""
from collections import OrderedDict
import datetime
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from base64 import b64encode
from hashlib import sha1
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit
from xml.sax.saxutils import escape

MOVE_SECONDS = float(os.environ.get('PTZ_MOVE_SECONDS', '1'))
LISTEN = os.environ.get('PTZ_LISTEN', '127.0.0.1:8081')
CONFIG = os.environ.get('PTZ_CONFIG', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cameras.json'))

WSSE = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd'
WSU = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd'
WSS_PROFILE = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0'
DEVICE = 'http://www.onvif.org/ver10/device/wsdl'
MEDIA = 'http://www.onvif.org/ver10/media/wsdl'
PTZ = 'http://www.onvif.org/ver20/ptz/wsdl'
SCHEMA = 'http://www.onvif.org/ver10/schema'


def log(msg):
    print(f'{time.strftime("%F %T")} {msg}', file=sys.stderr, flush=True)


def local(tag):
    return tag.rsplit('}', 1)[-1]


def find(root, name):
    """First descendant with this local name, ignoring XML namespaces."""
    return next((el for el in root.iter() if local(el.tag) == name), None)


def text(root, name, default=''):
    el = find(root, name)
    return el.text.strip() if el is not None and el.text else default


class OnvifError(Exception):
    pass


class Camera:
    def __init__(self, url, port=None):
        u = urlsplit(url)
        if not u.hostname:
            raise ValueError('no host in URL')
        self.user = unquote(u.username or '')
        self.password = unquote(u.password or '')
        self.base = f'http://{u.hostname}:{port or u.port or 80}'
        self.ptz_url = self.media_url = self.profile = None
        self.offset = 0.0  # camera clock minus ours: WS-Security timestamps must match the camera
        self.lock = threading.RLock()
        self.command_lock = threading.Lock()
        self.sequences = OrderedDict()
        self.generation = 0
        self.stop_timer = None

    def call(self, url, body, auth=True, timeout=5):
        header = ''
        if auth:
            nonce = os.urandom(16)
            now = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=self.offset)
            created = now.strftime('%Y-%m-%dT%H:%M:%SZ')
            digest = b64encode(sha1(nonce + created.encode() + self.password.encode()).digest()).decode()
            header = (
                f'<s:Header><Security xmlns="{WSSE}"><UsernameToken>'
                f'<Username>{escape(self.user)}</Username>'
                f'<Password Type="{WSS_PROFILE}#PasswordDigest">{digest}</Password>'
                f'<Nonce>{b64encode(nonce).decode()}</Nonce>'
                f'<Created xmlns="{WSU}">{created}</Created>'
                '</UsernameToken></Security></s:Header>'
            )
        envelope = f'<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">{header}<s:Body>{body}</s:Body></s:Envelope>'
        req = urllib.request.Request(url, envelope.encode(), {'Content-Type': 'application/soap+xml; charset=utf-8'})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                data = res.read()
        except urllib.error.HTTPError as e:
            data = e.read()  # SOAP faults come back as HTTP 400/500 with the reason in the body
        except OSError as e:
            raise OnvifError(f'camera unreachable: {e}') from e
        try:
            root = ET.fromstring(data)
        except ET.ParseError as e:
            raise OnvifError('camera sent a non-SOAP reply') from e
        fault = find(root, 'Fault')
        if fault is not None:
            raise OnvifError(text(fault, 'Text') or text(fault, 'Value') or 'SOAP fault')
        return root

    def service(self, xaddr):
        # Keep only the path: the camera may advertise an address that is not reachable from here
        return self.base + (urlsplit(xaddr).path or '/onvif/device_service')

    def connect(self):
        device = self.base + '/onvif/device_service'
        try:
            dt = find(self.call(device, f'<GetSystemDateAndTime xmlns="{DEVICE}"/>', auth=False), 'UTCDateTime')
            if dt is not None:
                v = {k: int(text(dt, k, '0')) for k in ('Year', 'Month', 'Day', 'Hour', 'Minute', 'Second')}
                cam = datetime.datetime(v['Year'], v['Month'], v['Day'], v['Hour'], v['Minute'], v['Second'],
                                        tzinfo=datetime.timezone.utc)
                self.offset = (cam - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
        except (OnvifError, ValueError):
            self.offset = 0.0
        caps = self.call(device, f'<GetCapabilities xmlns="{DEVICE}"><Category>All</Category></GetCapabilities>')
        ptz, media = find(caps, 'PTZ'), find(caps, 'Media')
        if ptz is None or media is None:
            raise OnvifError('camera has no ONVIF PTZ service')
        self.ptz_url = self.service(text(ptz, 'XAddr'))
        self.media_url = self.service(text(media, 'XAddr'))
        profiles = self.call(self.media_url, f'<GetProfiles xmlns="{MEDIA}"/>')
        for p in profiles.iter():
            if local(p.tag) == 'Profiles' and find(p, 'PTZConfiguration') is not None:
                self.profile = p.get('token')
                break
        else:
            raise OnvifError('no media profile with PTZ')

    def run(self, op):
        """Run op() under the camera lock, connecting first; reconnect once on failure."""
        with self.lock:
            for attempt in (1, 2):
                try:
                    if not self.profile:
                        self.connect()
                    return op()
                except OnvifError:
                    self.profile = None  # stale clock offset, rebooted camera...: start over
                    if attempt == 2:
                        raise

    def ptz(self, body, timeout=5):
        return self.call(self.ptz_url, body.replace('{profile}', f'<ProfileToken>{escape(self.profile)}</ProfileToken>'), timeout=timeout)

    def command(self, session, seq):
        # HTTP requests can arrive out of order after the user releases a button.
        with self.command_lock:
            if session:
                if seq <= self.sequences.get(session, -1):
                    return None
                self.sequences[session] = seq
                self.sequences.move_to_end(session)
                if len(self.sequences) > 128:
                    self.sequences.popitem(last=False)
            self.generation += 1
            return self.generation

    def move(self, x, y, session='', seq=0):
        deadline = time.monotonic() + MOVE_SECONDS
        generation = self.command(session, seq)
        if generation is None:
            return
        with self.lock:
            if generation != self.generation or time.monotonic() >= deadline:
                return
            if not self.profile:
                self.connect()
            if generation != self.generation or time.monotonic() >= deadline:
                return
            if self.stop_timer:
                self.stop_timer.cancel()
            # Arm before sending: the camera may move even if its reply is lost.
            timer = threading.Timer(MOVE_SECONDS, self.stop_quietly)
            self.stop_timer = timer
            timer.daemon = True
            timer.start()
            self.ptz(
                f'<ContinuousMove xmlns="{PTZ}">{{profile}}<Velocity>'
                f'<PanTilt xmlns="{SCHEMA}" x="{x:.2f}" y="{y:.2f}"/></Velocity>'
                f'<Timeout>PT{MOVE_SECONDS:g}S</Timeout></ContinuousMove>', timeout=MOVE_SECONDS)

    def stop(self, session='', seq=0):
        generation = self.command(session, seq)
        if generation is None:
            return
        with self.lock:
            if generation == self.generation:
                self.stop_locked()

    def stop_locked(self):
        if self.stop_timer:
            self.stop_timer.cancel()
            self.stop_timer = None
        self.run(lambda: self.ptz(
            f'<Stop xmlns="{PTZ}">{{profile}}<PanTilt>true</PanTilt><Zoom>false</Zoom></Stop>', timeout=1))

    def stop_quietly(self):
        with self.lock:
            if self.stop_timer is not threading.current_thread():
                return
            try:
                self.stop_locked()
            except OnvifError as e:
                log(f'auto-stop failed: {e}')

    def presets(self):
        root = self.run(lambda: self.ptz(f'<GetPresets xmlns="{PTZ}">{{profile}}</GetPresets>'))
        return [{'token': p.get('token'), 'name': text(p, 'Name') or p.get('token')}
                for p in root.iter() if local(p.tag) == 'Preset' and p.get('token')]

    def goto(self, token):
        self.run(lambda: self.ptz(
            f'<GotoPreset xmlns="{PTZ}">{{profile}}<PresetToken>{escape(token)}</PresetToken></GotoPreset>'))


def load_cameras():
    with open(CONFIG, encoding='utf-8') as f:
        conf = json.load(f)
    cams = {}
    for cam_id, c in conf.items():
        missing = [v for v in re.findall(r'\$\{(\w+)\}', c['onvif']) if not os.environ.get(v)]
        if missing:
            log(f'{cam_id}: PTZ off, {", ".join(missing)} not set')
            continue
        url = re.sub(r'\$\{(\w+)\}', lambda m: os.environ[m[1]], c['onvif'])
        try:
            cams[cam_id] = Camera(url, c.get('port'))
        except ValueError as e:
            log(f'{cam_id}: PTZ off, {e}')
            continue
        log(f'{cam_id}: PTZ via {cams[cam_id].base}')
    return cams


CAMERAS = {}
ROUTE = re.compile(r'^/api/ptz/([A-Za-z0-9_-]+)(?:/(move|stop|preset))?$')


def speed(v):
    v = float(v)
    if v != v:  # NaN
        raise ValueError('bad speed')
    return max(-1.0, min(1.0, v))


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def reply(self, status, obj=None):
        body = json.dumps(obj if obj is not None else {}, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def route(self):
        m = ROUTE.match(self.path.split('?', 1)[0])
        cam = m and CAMERAS.get(m[1])
        if not cam:
            self.reply(404, {'error': 'camera has no PTZ'})
            return None, None
        return cam, m[2]

    def do_GET(self):
        if self.path == '/healthz':
            self.reply(200, {'ok': True})
            return
        cam, action = self.route()
        if not cam:
            return
        if action:
            self.reply(405, {'error': 'use POST'})
            return
        try:
            self.reply(200, {'presets': cam.presets()})
        except OnvifError as e:
            self.reply(502, {'error': str(e)})

    def do_POST(self):
        cam, action = self.route()
        if not cam:
            return
        if not action:
            self.reply(405, {'error': 'use GET'})
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
            data = json.loads(self.rfile.read(length) or b'{}') if 0 < length <= 1024 else {}
            if not isinstance(data, dict):
                raise ValueError('bad body')
            session = data.get('session', '')
            seq = data.get('seq', 0)
            if not isinstance(session, str) or len(session) > 64 or not isinstance(seq, int):
                raise ValueError('bad command')
            if action == 'move':
                cam.move(speed(data.get('x', 0)), speed(data.get('y', 0)), session, seq)
            elif action == 'stop':
                cam.stop(session, seq)
            else:
                cam.goto(str(data['token']))
            self.reply(200, {'ok': True})
        except (ValueError, KeyError, TypeError):
            self.reply(400, {'error': 'bad request'})
        except OnvifError as e:
            log(f'{action}: {e}')
            self.reply(502, {'error': str(e)})

    def log_message(self, fmt, *args):
        pass  # one line per held-button repeat would flood the log


def main():
    global CAMERAS
    CAMERAS = load_cameras()
    host, port = LISTEN.rsplit(':', 1)
    server = ThreadingHTTPServer((host, int(port)), Handler)
    log(f'listening on {LISTEN}')
    server.serve_forever()


if __name__ == '__main__':
    main()
