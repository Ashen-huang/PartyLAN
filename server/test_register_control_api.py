import concurrent.futures
import http.server
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

import bcrypt

import register
from gamecast_control import ControlPlane, verify_voice_token
from share_history import ShareHistory

ORIGINAL_FETCH_SFU_ROOM_STATES = register.fetch_sfu_room_states


DIAGNOSTIC_NUMBER_FIELDS = (
    "framesCaptured",
    "framesCapturedDelta",
    "capturedFps",
    "framesEncoded",
    "framesEncodedDelta",
    "encodedFps",
    "framesSent",
    "framesSentDelta",
    "sentFps",
    "keyFramesEncoded",
    "keyFramesEncodedDelta",
    "outboundPliCount",
    "outboundPliCountDelta",
    "outboundNackCount",
    "outboundNackCountDelta",
    "inboundPliCount",
    "inboundPliCountDelta",
    "inboundNackCount",
    "inboundNackCountDelta",
    "retransmittedPacketsSent",
    "retransmittedPacketsSentDelta",
    "retransmittedBytesSent",
    "retransmittedBytesSentDelta",
    "totalPacketSendDelayMs",
    "totalPacketSendDelayDeltaMs",
    "averagePacketSendDelayMs",
)


class RegisterControlAPITest(unittest.TestCase):
    def setUp(self):
        register.control_plane = ControlPlane(lease_id_factory=lambda: "lease-api")
        register.resolve_authenticated_user = lambda _headers: "tester"
        register.fetch_sfu_room_states = lambda: []
        register.rate_buckets.clear()
        register.quality_samples.clear()
        register.quality_clock = lambda: 1000.0
        self.original_htpasswd_file = register.HTPASSWD_FILE
        self.original_profile_dir = register.PROFILE_DIR
        self.original_voice_secret = register.GAMECAST_VOICE_SECRET
        register.GAMECAST_VOICE_SECRET = "test-voice-secret"
        self.temp_dir = tempfile.TemporaryDirectory()
        register.HTPASSWD_FILE = os.path.join(self.temp_dir.name, "users.htpasswd")
        register.PROFILE_DIR = os.path.join(self.temp_dir.name, "profiles")
        self.legacy_record = b"legacy:" + bcrypt.hashpw(b"legacy-pass", bcrypt.gensalt(rounds=4)) + b"\n"
        with open(register.HTPASSWD_FILE, "wb") as users_file:
            users_file.write(self.legacy_record)
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), register.Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = "http://127.0.0.1:%d" % self.server.server_port

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        register.HTPASSWD_FILE = self.original_htpasswd_file
        register.PROFILE_DIR = self.original_profile_dir
        register.GAMECAST_VOICE_SECRET = self.original_voice_secret
        self.temp_dir.cleanup()

    def request(self, method, path, payload=None):
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(
            self.base_url + path,
            data=body,
            method=method,
            headers={
                "Accept": "application/json",
                "Content-Type": "application/json",
                "Cookie": "user=tester",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_admin_acl_and_password_reset(self):
        route = '/api/admin/users'
        reset = route + '/password'
        payload = {'account':'legacy','newPassword':'new-test-password','confirmPassword':'new-test-password'}
        with mock.patch.object(register, 'ADMIN_ENABLED', True):
            with mock.patch.object(register, 'resolve_authenticated_user', return_value=None):
                self.assertEqual(self.request('GET',route)[0],401)
                self.assertEqual(self.request('POST',reset,payload)[0],401)
            for user in ('member', 'admin'):
                with mock.patch.object(register, 'resolve_authenticated_user',
                                       side_effect=lambda _, require_admin=False: None if require_admin else user):
                    self.assertEqual(self.request('GET',route)[0],403)
                    self.assertEqual(self.request('POST',reset,payload)[0],403)
            with mock.patch.object(register, 'resolve_authenticated_user', side_effect=lambda _headers, require_admin=False: "admin"):
                code,data=self.request('GET',route)
                self.assertEqual(code,200)
                self.assertEqual(data['users'],[{'account':'legacy','displayName':'legacy','isAdmin':False}])
                self.assertEqual(self.request('POST',reset,dict(payload,account='admin'))[0],403)
                self.assertEqual(self.request('POST',reset,payload)[0],200)
                self.assertEqual(self.request('POST','/api/register',{'user':'admin','pass':'test-only'})[0],400)
        records=Path(register.HTPASSWD_FILE).read_bytes().splitlines()
        self.assertTrue(bcrypt.checkpw(b'new-test-password', records[0].split(b':')[1]))
        self.assertIn(b'# partylan-revoked:legacy',records)

    def test_share_history_tracks_actual_phase_and_viewer_samples(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(register,'ADMIN_ENABLED',True), \
             mock.patch.object(register,'share_history',ShareHistory(Path(tmp)/'quality.db')), \
             mock.patch.object(register,'resolve_authenticated_user',side_effect=lambda _headers, require_admin=False: "admin"):
            room='test-share'
            host='host-tab'
            viewer='viewer-tab'
            self.assertEqual(self.request('POST','/api/presence/join',dict(room=room,participantId=host,clientType='web',role='owner',origin='web'))[0],200)
            self.assertEqual(self.request('POST','/api/presence/join',dict(room=room,participantId=viewer,clientType='web',role='member'))[0],200)
            status, body=self.request('POST','/api/share/claim',dict(room=room,participantId=host,phase='starting'))
            self.assertEqual(status,200)
            lease=body['lease']
            share=lease['shareSessionId']
            self.assertEqual(self.request('GET','/api/admin/shares')[1]['sessions'],[])
            post=dict(room=room,participantId=host,leaseId=lease['leaseId'])
            self.assertEqual(self.request('POST','/api/share/heartbeat',dict(post,phase='live'))[0],200)
            payload=dict(room=room,participantId=viewer,shareSessionId='0'*32,generation='1',
                         pairId='test',packetsReceivedDelta=95,packetsLostDelta=5,framesDroppedDelta=2,
                         decodedFps=30,incomingBitrateKbps=1240,jitterMs=6,protocolVersion=2,reportSeq=1,
                         sampleDurationMs=2000,jitterMeasured=False)
            self.assertEqual(self.request('POST','/api/quality/report',payload)[0],200)
            url='/api/admin/share?id='+share
            self.assertEqual(self.request('GET',url)[1]['points'],[])
            self.assertEqual(self.request('POST','/api/quality/report',dict(payload,reportSeq=2,shareSessionId=share))[0],200)
            detail=self.request('GET',url)[1]
            self.assertEqual(detail['viewer'],viewer)
            self.assertEqual(len(detail['members']),2)
            self.assertEqual(detail['summary']['lossPercent']['avg'],5)
            self.assertEqual(detail['summary']['fps']['max'],30)
            self.assertEqual(detail['summary']['downKbps']['min'],1240)
            self.assertIsNone(detail['summary']['jitterMs']['avg'])
            self.assertEqual(self.request('POST','/api/share/release',post)[0],200)
            row=self.request('GET','/api/admin/shares')[1]['sessions'][0]
            self.assertFalse(row['active'])
            self.assertLessEqual(row['startedAt'],row['endedAt'])
            self.assertLess(row['endedAt'],time.time()+1)


    def test_disabled_sfu_does_not_query_the_retired_service(self):
        with mock.patch.object(register, "GAMECAST_UNIFIED_SFU_ENABLED", False), \
             mock.patch.object(register, "GAMECAST_UNIFIED_SFU_CANARY_ROOMS", set()), \
             mock.patch.object(register.urllib.request, "urlopen") as urlopen:
            self.assertEqual(ORIGINAL_FETCH_SFU_ROOM_STATES(), [])
            urlopen.assert_not_called()

    def test_profile_api_reads_and_updates_only_the_authenticated_account(self):
        status, profile = self.request("GET", "/api/profile")
        self.assertEqual(status, 200)
        self.assertEqual(profile["displayName"], "tester")
        self.assertEqual(profile["roomName"], "tester")
        self.assertIsNone(profile["customRoomName"])

        status, saved = self.request(
            "POST",
            "/api/profile",
            {"user": "other", "displayName": "中文昵称", "roomName": "周末开黑"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(saved["displayName"], "中文昵称")
        self.assertEqual(saved["roomName"], "周末开黑")
        self.assertTrue(os.path.exists(os.path.join(register.PROFILE_DIR, "tester.json")))
        self.assertFalse(os.path.exists(os.path.join(register.PROFILE_DIR, "other.json")))

        status, loaded = self.request("GET", "/api/profile")
        self.assertEqual(status, 200)
        self.assertEqual(loaded["roomName"], "周末开黑")

    def test_existing_accounts_use_account_defaults_and_keep_custom_room_names(self):
        folder = Path(register.PROFILE_DIR)
        folder.mkdir()
        (folder / "tester.json").write_text(
            json.dumps({"version": 1, "displayName": "成员", "roomName": "周末开黑"}), encoding="utf-8"
        )
        profile = self.request("GET", "/api/profile")[1]
        self.assertEqual(profile["displayName"], "tester")
        self.assertEqual(profile["roomName"], "周末开黑")
        self.assertEqual(profile["customRoomName"], "周末开黑")

        status, joined = self.request("POST", "/api/presence/join", {
            "room": "tester", "participantId": "web-owner", "clientType": "web", "origin": "web",
        })
        self.assertEqual(status, 200)
        self.assertEqual(joined["participant"]["name"], "tester")
        with mock.patch.object(register, "resolve_authenticated_user", return_value="legacy"):
            status, joined = self.request("POST", "/api/presence/join", {
                "room": "tester", "participantId": "web-member", "clientType": "web",
            })
            self.assertEqual(status, 200)
            self.assertEqual(joined["participant"]["name"], "legacy")
        self.assertEqual(self.request("GET", "/api/rooms")[1]["rooms"][0]["roomName"], "周末开黑")

        self.assertEqual(self.request("POST", "/api/profile", {"roomName": ""})[1]["roomName"], "tester")
        state_url = "/api/room-state?room=tester"
        self.assertEqual(self.request("GET", state_url)[1]["state"]["roomName"], "tester")
        self.assertEqual(self.request("POST", "/api/profile", {"displayName": "成员"})[0], 200)
        self.assertEqual(self.request("GET", state_url)[1]["state"]["roomName"], "成员")

    def test_legacy_room_name_that_was_the_account_now_follows_the_username(self):
        folder = Path(register.PROFILE_DIR)
        folder.mkdir()
        (folder / "tester.json").write_text(
            json.dumps({"displayName": "已经设置的用户名", "roomName": "tester"}), encoding="utf-8"
        )
        profile = self.request("GET", "/api/profile")[1]
        self.assertEqual(profile["displayName"], "已经设置的用户名")
        self.assertEqual(profile["roomName"], "已经设置的用户名")
        self.assertIsNone(profile["customRoomName"])
        saved = self.request("POST", "/api/profile", {"roomName": "新的房间名"})[1]
        self.assertEqual(saved["displayName"], "已经设置的用户名")
        self.assertEqual(saved["roomName"], "新的房间名")

    def test_register_confirms_password_and_keeps_public_name_separate(self):
        payload = {"user": "new_account", "displayName": "新成员", "pass": "example-password"}
        self.assertEqual(self.request("POST", "/api/register", payload)[0], 400)
        self.assertEqual(Path(register.HTPASSWD_FILE).read_bytes(), self.legacy_record)
        payload["confirmPassword"] = payload["pass"]
        self.assertEqual(self.request("POST", "/api/register", payload)[0], 200)

        with mock.patch.object(register, "resolve_authenticated_user", return_value="new_account"):
            self.assertEqual(self.request("GET", "/api/profile")[1]["roomName"], "新成员")
            # A join request must use the saved public name even if a stale browser sends the account.
            status, response = self.request("POST", "/api/presence/join", {
                "room": "new_account", "participantId": "web-new",
                "clientType": "web", "origin": "web", "name": "new_account",
            })
            self.assertEqual(status, 200)
            self.assertEqual(response["participant"]["name"], "新成员")
            self.assertEqual(self.request("GET", "/api/rooms")[1]["rooms"][0]["roomName"], "新成员")
            self.assertEqual(self.request("POST", "/api/profile", {"displayName": "改名"})[1]["roomName"], "改名")
            self.assertEqual(self.request("POST", "/api/profile", {"roomName": "测试房间"})[1]["roomName"], "测试房间")
            self.assertEqual(self.request("POST", "/api/profile", {"displayName": "再改名"})[1]["roomName"], "测试房间")
            self.assertEqual(self.request("POST", "/api/profile", {"roomName": ""})[1]["roomName"], "再改名")
            self.assertEqual(self.request("GET", "/api/room-state?room=new_account")[1]["state"]["roomName"], "再改名")

    def test_password_change_checks_session_and_current_password(self):
        endpoint = "/api/profile/password"
        payload = {
            "currentPassword": "incorrect",
            "newPassword": "new-password",
            "confirmPassword": "new-password",
            "user": "other",
        }

        with mock.patch.object(register, "resolve_authenticated_user", return_value=None):
            self.assertEqual(self.request("POST", endpoint, payload)[0], 401)
        with mock.patch.object(register, "resolve_authenticated_user", return_value="legacy"):
            self.assertEqual(self.request("POST", endpoint, payload)[0], 400)
            self.assertEqual(Path(register.HTPASSWD_FILE).read_bytes(), self.legacy_record)
            payload["currentPassword"] = "legacy-pass"
            self.assertEqual(self.request("POST", endpoint, payload)[0], 200)
            self.assertEqual(self.request("POST", endpoint, payload)[0], 400)
        new_hash = Path(register.HTPASSWD_FILE).read_bytes().splitlines()[0].split(b":", 1)[1]
        self.assertTrue(bcrypt.checkpw(b"new-password", new_hash))
        self.assertFalse(bcrypt.checkpw(b"legacy-pass", new_hash))

    def test_profile_api_requires_authentication_and_rejects_invalid_names(self):
        original_resolver = register.resolve_authenticated_user
        register.resolve_authenticated_user = lambda _headers: None
        try:
            status, response = self.request(
                "POST", "/api/profile", {"displayName": "Guest", "roomName": "Guest"}
            )
        finally:
            register.resolve_authenticated_user = original_resolver
        self.assertEqual(status, 401)
        self.assertFalse(response["ok"])

        for value in ("  ", "x" * 65, "bad\nname"):
            status, response = self.request(
                "POST", "/api/profile", {"displayName": value, "roomName": "有效房间名"}
            )
            self.assertEqual(status, 400)
            self.assertFalse(response["ok"])

    def test_room_list_uses_chinese_label_without_changing_join_id(self):
        register.write_profile(register.PROFILE_DIR, "tester", "中文昵称", "夜猫子房间")
        with mock.patch.object(
            register, "list_room_states", return_value=[{"room": "tester", "user": "tester", "active": True}]
        ):
            status, response = self.request("GET", "/api/rooms")

        self.assertEqual(status, 200)
        self.assertEqual(response["rooms"][0]["room"], "tester")
        self.assertEqual(response["rooms"][0]["roomName"], "夜猫子房间")

    def test_presence_origin_and_share_lock_routes(self):
        status, joined = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "cross-room",
                "participantId": "client-owner",
                "clientType": "client",
                "origin": "client",
                "role": "owner",
                "name": "Desktop",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(joined["room"]["origin"], "client")

        status, _ = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "cross-room",
                "participantId": "web-member",
                "clientType": "web",
                "origin": "web",
                "role": "member",
                "name": "Browser",
            },
        )
        self.assertEqual(status, 200)

        status, presence = self.request("GET", "/api/presence?room=cross-room")
        self.assertEqual(status, 200)
        self.assertEqual(presence["count"], 2)
        self.assertEqual(presence["room"]["origin"], "client")

        status, claimed = self.request(
            "POST",
            "/api/share/claim",
            {"room": "cross-room", "participantId": "client-owner", "sfu": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(claimed["lease"]["leaseId"], "lease-api")
        self.assertTrue(claimed["room"]["sharing"])

        status, conflict = self.request(
            "POST",
            "/api/share/claim",
            {"room": "cross-room", "participantId": "web-member", "sfu": True},
        )
        self.assertEqual(status, 409)
        self.assertEqual(conflict["code"], "share_locked")
        self.assertEqual(conflict["error"], "已有用户正在共享，请在对方停止共享后重试")
        self.assertEqual(conflict["message"], conflict["error"])

        status, released = self.request(
            "POST",
            "/api/share/release",
            {
                "room": "cross-room",
                "participantId": "client-owner",
                "leaseId": "lease-api",
            },
        )
        self.assertEqual(status, 200)
        self.assertFalse(released["room"]["sharing"])

    def test_unified_api_exposes_phase_and_capability_contract(self):
        register.control_plane = ControlPlane(
            lease_id_factory=lambda: "unified-api-lease",
            unified_sfu_enabled=True,
        )
        capabilities = {
            "sfuViewer": True,
            "sfuHost": True,
            "h264": True,
            "opus": True,
        }
        status, joined = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "unified-api-room",
                "participantId": "web-api",
                "clientType": "web",
                "origin": "web",
                "role": "owner",
                "name": "Browser",
                "mediaProtocolVersion": 1,
                "capabilities": capabilities,
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(joined["participant"]["mediaProtocolVersion"], 1)
        self.assertEqual(joined["participant"]["capabilities"], capabilities)
        self.assertEqual(joined["room"]["mediaMode"], "sfu")

        status, claimed = self.request(
            "POST",
            "/api/share/claim",
            {
                "room": "unified-api-room",
                "participantId": "web-api",
                "mediaMode": "sfu",
                "phase": "starting",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(claimed["lease"]["phase"], "starting")
        self.assertFalse(claimed["room"]["sfu"])

        status, live = self.request(
            "POST",
            "/api/share/heartbeat",
            {
                "room": "unified-api-room",
                "participantId": "web-api",
                "leaseId": "unified-api-lease",
                "phase": "live",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(live["lease"]["phase"], "live")
        self.assertTrue(live["room"]["sfu"])

    def test_sfu_session_snapshot_cannot_promote_a_starting_lease(self):
        register.control_plane = ControlPlane(
            lease_id_factory=lambda: "starting-api-lease",
            unified_sfu_enabled=True,
        )
        status, _ = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "starting-api-room",
                "participantId": "client-api",
                "clientType": "client",
                "origin": "client",
                "role": "owner",
                "name": "Desktop",
                "mediaProtocolVersion": 1,
                "capabilities": {
                    "sfuViewer": True,
                    "sfuHost": True,
                    "h264": True,
                    "opus": True,
                },
            },
        )
        self.assertEqual(status, 200)
        status, _ = self.request(
            "POST",
            "/api/share/claim",
            {
                "room": "starting-api-room",
                "participantId": "client-api",
                "mediaMode": "sfu",
                "phase": "starting",
            },
        )
        self.assertEqual(status, 200)
        register.fetch_sfu_room_states = lambda: [
            {
                "room": "starting-api-room",
                "active": True,
                "sharing": True,
                "sfu": True,
                "hostConnected": True,
                "trackCount": 1,
            }
        ]

        status, response = self.request(
            "GET", "/api/room-state?room=starting-api-room"
        )
        self.assertEqual(status, 200)
        self.assertEqual(response["state"]["sharePhase"], "starting")
        self.assertTrue(response["state"]["sharing"])
        self.assertFalse(response["state"]["sfu"])

    def test_voice_token_requires_authenticated_client_presence(self):
        status, _ = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "voice-room",
                "participantId": "client-voice",
                "clientType": "client",
                "origin": "client",
                "role": "owner",
                "name": "Desktop",
            },
        )
        self.assertEqual(status, 200)

        status, response = self.request(
            "POST",
            "/api/voice/token",
            {"room": "voice-room", "participantId": "client-voice"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(response["ok"])
        self.assertNotIn("test-voice-secret", json.dumps(response))
        claims = verify_voice_token(
            "test-voice-secret", response["token"], now=response["expiresAtUnix"] - 1
        )
        self.assertEqual(claims["room"], "voice-room")
        self.assertEqual(claims["participantId"], "client-voice")

        original_resolver = register.resolve_authenticated_user
        register.resolve_authenticated_user = lambda _headers: None
        try:
            status, response = self.request(
                "POST",
                "/api/voice/token",
                {"room": "voice-room", "participantId": "client-voice"},
            )
        finally:
            register.resolve_authenticated_user = original_resolver
        self.assertEqual(status, 401)
        self.assertFalse(response["ok"])

    def test_voice_token_accepts_web_presence_and_rejects_missing_secret(self):
        status, _ = self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "web-voice-room",
                "participantId": "web-voice",
                "clientType": "web",
                "origin": "web",
                "role": "owner",
                "name": "Browser",
            },
        )
        self.assertEqual(status, 200)
        status, response = self.request(
            "POST",
            "/api/voice/token",
            {"room": "web-voice-room", "participantId": "web-voice"},
        )
        self.assertEqual(status, 200)
        claims = verify_voice_token("test-voice-secret", response["token"])
        self.assertEqual(claims["clientType"], "web")
        self.assertEqual(claims["exp"] - claims["iat"], 60)

        register.GAMECAST_VOICE_SECRET = ""
        status, response = self.request(
            "POST",
            "/api/voice/token",
            {"room": "web-voice-room", "participantId": "web-voice"},
        )
        self.assertEqual(status, 503)
        self.assertEqual(response["code"], "voice_unavailable")

    def test_quality_report_requires_active_room_participant(self):
        status, response = self.request(
            "POST",
            "/api/quality/report",
            {
                "room": "quality-room",
                "participantId": "missing-viewer",
                "generation": "g1",
                "pairId": "p1",
                "packetsReceivedDelta": 100,
                "packetsLostDelta": 8,
                "decodedFps": 18,
                "incomingBitrateKbps": 1200,
                "jitterMs": 120,
                "framesDroppedDelta": 2,
            },
        )

        self.assertEqual(status, 404)
        self.assertEqual(response["code"], "participant_not_found")

    def test_quality_snapshot_is_room_scoped_owner_only_and_expires(self):
        for participant in (
            {
                "room": "quality-room",
                "participantId": "web-owner",
                "clientType": "web",
                "origin": "web",
                "role": "owner",
                "name": "Browser Owner",
            },
            {
                "room": "quality-room",
                "participantId": "web-viewer",
                "clientType": "web",
                "origin": "web",
                "role": "member",
                "name": "Browser",
            },
        ):
            status, _ = self.request("POST", "/api/presence/join", participant)
            self.assertEqual(status, 200)

        payload = {
            "room": "quality-room",
            "participantId": "web-viewer",
            "screegoSessionId": "session-a",
            "generation": "g1",
            "pairId": "relay-udp",
            "packetsReceivedDelta": 100,
            "packetsLostDelta": 8,
            "decodedFps": 18,
            "incomingBitrateKbps": 1200,
            "jitterMs": 120,
            "framesDroppedDelta": 2,
            "bufferTargetMs": 220,
            "bufferActualMs": 347,
            "bufferReason": "network-buffering",
            "flowDeficit": True,
        }
        status, report = self.request("POST", "/api/quality/report", payload)
        self.assertEqual(status, 200)
        self.assertTrue(report["ok"])

        second_payload = dict(payload)
        second_payload["screegoSessionId"] = "session-b"
        second_payload["decodedFps"] = 30
        status, report = self.request("POST", "/api/quality/report", second_payload)
        self.assertEqual(status, 200)
        self.assertTrue(report["ok"])

        status, forbidden = self.request(
            "GET",
            "/api/quality/snapshot?room=quality-room&participantId=web-viewer",
        )
        self.assertEqual(status, 403)
        self.assertEqual(forbidden["code"], "quality_snapshot_forbidden")

        status, snapshot = self.request(
            "GET",
            "/api/quality/snapshot?room=quality-room&participantId=web-owner",
        )
        self.assertEqual(status, 200)
        self.assertEqual(snapshot["count"], 2)
        self.assertEqual(
            [sample["screegoSessionId"] for sample in snapshot["samples"]],
            ["session-a", "session-b"],
        )
        self.assertTrue(
            all(sample["participantId"] == "web-viewer" for sample in snapshot["samples"])
        )
        self.assertTrue(
            all(sample["packetsLostDelta"] == 8 for sample in snapshot["samples"])
        )
        self.assertTrue(
            all(sample["bufferTargetMs"] == 220 for sample in snapshot["samples"])
        )
        self.assertTrue(
            all(sample["bufferActualMs"] == 347 for sample in snapshot["samples"])
        )
        self.assertTrue(all(sample["flowDeficit"] for sample in snapshot["samples"]))
        self.assertNotIn("candidateAddress", snapshot["samples"][0])

        invalid_payload = dict(payload)
        invalid_payload["screegoSessionId"] = "bad session id"
        status, invalid = self.request("POST", "/api/quality/report", invalid_payload)
        self.assertEqual(status, 400)
        self.assertEqual(invalid["code"], "quality_sample_invalid")

        invalid_buffer = dict(payload)
        invalid_buffer["bufferTargetMs"] = 301
        status, invalid = self.request("POST", "/api/quality/report", invalid_buffer)
        self.assertEqual(status, 200)
        self.assertTrue(invalid["ok"])
        self.assertEqual(
            register.quality_samples["quality-room"][("web-viewer", "session-a")]["bufferTargetMs"],
            300,
        )

        invalid_layer = dict(payload)
        invalid_layer["layer"] = "q"
        status, invalid = self.request("POST", "/api/quality/report", invalid_layer)
        self.assertEqual(status, 400)
        self.assertEqual(invalid["code"], "quality_sample_invalid")

        register.quality_clock = lambda: 1008.1
        status, expired = self.request(
            "GET",
            "/api/quality/snapshot?room=quality-room&participantId=web-owner",
        )
        self.assertEqual(status, 200)
        self.assertEqual(expired["count"], 0)

    def test_quality_snapshot_rejects_repeated_or_out_of_order_report_sequences(self):
        for participant in (
            {
                "room": "sequence-room",
                "participantId": "web-owner",
                "clientType": "web",
                "origin": "web",
                "role": "owner",
                "name": "Browser Owner",
            },
            {
                "room": "sequence-room",
                "participantId": "web-viewer",
                "clientType": "web",
                "origin": "web",
                "role": "member",
                "name": "Browser Viewer",
            },
        ):
            status, _ = self.request("POST", "/api/presence/join", participant)
            self.assertEqual(status, 200)

        payload = {
            "room": "sequence-room",
            "participantId": "web-viewer",
            "screegoSessionId": "session-a",
            "generation": "g1",
            "pairId": "relay-udp",
            "packetsReceivedDelta": 120,
            "packetsLostDelta": 0,
            "decodedFps": 45,
            "incomingBitrateKbps": 2000,
            "jitterMs": 8,
            "framesDroppedDelta": 0,
            "protocolVersion": 2,
            "reportSeq": 2,
        }
        status, accepted = self.request("POST", "/api/quality/report", payload)
        self.assertEqual(status, 200)
        self.assertTrue(accepted["accepted"])

        register.quality_clock = lambda: 1001.0
        stale_payload = dict(payload, reportSeq=1, decodedFps=1)
        status, ignored = self.request("POST", "/api/quality/report", stale_payload)
        self.assertEqual(status, 200)
        self.assertFalse(ignored["accepted"])

        status, snapshot = self.request(
            "GET", "/api/quality/snapshot?room=sequence-room&participantId=web-owner",
        )
        self.assertEqual(status, 200)
        self.assertEqual(snapshot["count"], 1)
        self.assertEqual(snapshot["samples"][0]["reportSeq"], 2)
        self.assertEqual(snapshot["samples"][0]["decodedFps"], 45)
        self.assertEqual(snapshot["samples"][0]["ageSeconds"], 1)

    def test_legacy_room_state_cannot_clear_active_lease(self):
        self.request(
            "POST",
            "/api/presence/join",
            {
                "room": "legacy-room",
                "participantId": "client-owner",
                "clientType": "client",
                "origin": "client",
                "role": "owner",
                "name": "Desktop",
            },
        )
        self.request(
            "POST",
            "/api/share/claim",
            {"room": "legacy-room", "participantId": "client-owner", "sfu": True},
        )

        status, response = self.request(
            "POST",
            "/api/room-state",
            {
                "room": "legacy-room",
                "active": True,
                "sharing": False,
                "sfu": False,
                "origin": "client",
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(response["state"]["sharing"])
        self.assertTrue(response["state"]["sfu"])

    def test_webrtc_stats_payload_is_bounded_and_drops_sensitive_fields(self):
        diagnostic_values = {
            field: index + 0.25 for index, field in enumerate(DIAGNOSTIC_NUMBER_FIELDS)
        }
        submitted = {
            "event": "webrtc_sample",
            "policyVersion": "ice-shadow-v1",
            "room": "stats-room",
            "peer": "pc-1",
            "path": "turn",
            "transport": "tcp",
            "localCandidateType": "relay",
            "remoteCandidateType": "srflx",
            "localAddressFamily": "ipv4",
            "remoteAddressFamily": "ipv4",
            "lossPercent": 8.2,
            "jitterMs": 150,
            "rttMs": 120,
            "upKbps": 320,
            "downKbps": 280,
            "packetsReceivedDelta": 100,
            "packetsLostDelta": 9,
            "qualityStatus": "degraded-suspected",
            "shadowAction": "would_restart_ice",
            "adaptivePolicyVersion": "adaptive-per-peer-v1",
            "adaptiveDecision": "downshift:0->1",
            "adaptiveLevel": 1,
            "adaptiveScale": 1.5,
            "adaptiveMaxBitrate": 3000000,
            "telemetryResetReason": "outbound-identity-changed,optional-counter-reset",
            "requestedWidth": 1920,
            "requestedHeight": 1080,
            "requestedFrameRate": 60,
            "actualWidth": 1920,
            "actualHeight": 1080,
            "actualFrameRate": 45,
            "captureDisplaySurface": "window",
            "captureConstraintStatus": "fallback-applied",
            "captureConstraintAttempt": "1080p45",
            "candidateAddress": "10.0.0.2",
            "credential": "secret",
            "sdp": "v=0",
            "nested": {"secret": True},
            "unknownTelemetry": 999,
            "diagnosticPacketsSentDelta": 77,
            "serverNote": "x" * 500,
        }
        submitted.update(diagnostic_values)

        payload = register.sanitize_stats_payload(submitted)

        self.assertEqual(payload["transport"], "tcp")
        self.assertEqual(payload["shadowAction"], "would_restart_ice")
        self.assertEqual(payload["adaptiveDecision"], "downshift:0->1")
        self.assertEqual(payload["adaptiveLevel"], 1)
        self.assertEqual(payload["adaptiveScale"], 1.5)
        self.assertEqual(payload["requestedFrameRate"], 60)
        self.assertEqual(payload["actualFrameRate"], 45)
        self.assertEqual(payload["captureConstraintStatus"], "fallback-applied")
        self.assertEqual(
            payload["telemetryResetReason"],
            "outbound-identity-changed,optional-counter-reset",
        )
        for field, value in diagnostic_values.items():
            self.assertEqual(payload[field], value, field)
        self.assertLessEqual(len(payload["serverNote"]), 160)
        self.assertNotIn("candidateAddress", payload)
        self.assertNotIn("credential", payload)
        self.assertNotIn("sdp", payload)
        self.assertNotIn("nested", payload)
        self.assertNotIn("unknownTelemetry", payload)
        self.assertNotIn("diagnosticPacketsSentDelta", payload)

    def test_webrtc_stats_post_writes_public_telemetry_to_jsonl_only(self):
        diagnostic_values = {
            field: index + 1 for index, field in enumerate(DIAGNOSTIC_NUMBER_FIELDS)
        }
        submitted = {
            "event": "webrtc_sample",
            "room": "stats-room",
            "adaptiveConfiguredFps": 30,
            "telemetryResetReason": "media-source-identity-changed",
            "candidateAddress": "10.0.0.2",
            "credential": "secret",
            "sdp": "v=0",
            "nested": {"secret": True},
            "unknownTelemetry": 999,
            "diagnosticPacketsSentDelta": 77,
        }
        submitted.update(diagnostic_values)
        stats_dir = Path(self.temp_dir.name) / "stats"
        stats_dir.mkdir()

        with mock.patch.object(register, "STATS_DIR", str(stats_dir)):
            status, response = self.request("POST", "/api/stats", submitted)
            records = [
                json.loads(line)
                for line in Path(register.get_stats_path()).read_text(encoding="utf-8").splitlines()
            ]

        self.assertEqual(status, 200)
        self.assertTrue(response["ok"])
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record["adaptiveConfiguredFps"], 30)
        self.assertEqual(record["telemetryResetReason"], "media-source-identity-changed")
        for field, value in diagnostic_values.items():
            self.assertEqual(record[field], value, field)
        self.assertTrue(record["_ts"])
        self.assertNotIn("candidateAddress", record)
        self.assertNotIn("credential", record)
        self.assertNotIn("sdp", record)
        self.assertNotIn("nested", record)
        self.assertNotIn("unknownTelemetry", record)
        self.assertNotIn("diagnosticPacketsSentDelta", record)

    def test_webrtc_stats_post_requires_an_authenticated_session(self):
        original_resolver = register.resolve_authenticated_user
        register.resolve_authenticated_user = lambda _headers: None
        try:
            status, response = self.request(
                "POST", "/api/stats", {"event": "webrtc_sample", "room": "stats-room"}
            )
        finally:
            register.resolve_authenticated_user = original_resolver

        self.assertEqual(status, 401)
        self.assertFalse(response["ok"])

    def test_register_succeeds_without_the_htpasswd_command_and_preserves_existing_users(self):
        with mock.patch.dict(os.environ, {"PATH": ""}):
            status, response = self.request(
                "POST",
                "/api/register",
                {"user": "new_user", "pass": "correct horse battery staple"},
            )

        self.assertEqual(status, 200)
        self.assertTrue(response["ok"])
        with open(register.HTPASSWD_FILE, "rb") as users_file:
            records = users_file.read()
        self.assertTrue(records.startswith(self.legacy_record))
        new_record = next(line for line in records.splitlines() if line.startswith(b"new_user:"))
        self.assertTrue(bcrypt.checkpw(b"correct horse battery staple", new_record.split(b":", 1)[1]))

    def test_concurrent_registration_creates_only_one_record_for_a_username(self):
        def register_same_user(_index):
            return self.request(
                "POST",
                "/api/register",
                {"user": "same_user", "pass": "shared-password"},
            )[0]

        with mock.patch.dict(os.environ, {"PATH": ""}):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
                statuses = list(executor.map(register_same_user, range(2)))

        self.assertEqual(sorted(statuses), [200, 409])
        with open(register.HTPASSWD_FILE, "rb") as users_file:
            matching = [line for line in users_file.read().splitlines() if line.startswith(b"same_user:")]
        self.assertEqual(len(matching), 1)

    def test_atomic_replace_failure_keeps_the_original_credentials_file(self):
        with mock.patch.object(register.os, "replace", side_effect=OSError("replace failed")) as replace:
            status, response = self.request(
                "POST",
                "/api/register",
                {"user": "write_failure", "pass": "shared-password"},
            )

        self.assertEqual(status, 500)
        self.assertFalse(response["ok"])
        replace.assert_called_once()
        with open(register.HTPASSWD_FILE, "rb") as users_file:
            self.assertEqual(users_file.read(), self.legacy_record)
        self.assertEqual(
            sorted(os.listdir(self.temp_dir.name)),
            ["users.htpasswd", "users.htpasswd.lock"],
        )

    def test_deployment_mounts_the_credentials_directory_for_atomic_updates(self):
        compose_path = Path(__file__).parent / "screego" / "deploy" / "docker-compose.yml"
        compose = compose_path.read_text(encoding="utf-8")

        self.assertIn(
            "${SCREEGO_USERS_DIR_HOST:-/etc/gamecast-sfu/users}:/app/users:ro",
            compose,
        )
        self.assertIn("SCREEGO_USERS_FILE: /app/users/users.htpasswd", compose)
        self.assertNotIn("SCREEGO_USERS_FILE_HOST:-", compose)

    def test_deployment_register_is_byte_identical_to_source(self):
        source_path = Path(register.__file__).resolve()
        deploy_path = source_path.parent / "screego" / "deploy" / "register.py"

        self.assertEqual(source_path.read_bytes(), deploy_path.read_bytes())

    def test_deployment_profile_store_is_byte_identical_to_source(self):
        source_path = Path(register.__file__).resolve().parent / "profile_store.py"
        deploy_path = source_path.parent / "screego" / "deploy" / "profile_store.py"
        self.assertEqual(source_path.read_bytes(), deploy_path.read_bytes())

    def test_deployment_user_management_is_byte_identical_to_source(self):
        server_path = Path(register.__file__).resolve().parent
        deploy_path = server_path / "screego" / "deploy"

        for name in ("credential_store.py", "manage_user.py"):
            self.assertEqual(
                (server_path / name).read_bytes(),
                (deploy_path / name).read_bytes(),
            )

    def test_nginx_proxies_quality_control_api(self):
        nginx_path = Path(__file__).parent / "screego" / "deploy" / "nginx-screego.conf"
        nginx = nginx_path.read_text(encoding="utf-8")
        self.assertIn("location /api/quality", nginx)
        self.assertIn("location /api/profile", nginx)
        self.assertIn("proxy_pass http://127.0.0.1:5052;", nginx)


if __name__ == "__main__":
    unittest.main()
