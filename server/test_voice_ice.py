import base64
import hashlib
import hmac
import unittest
from gamecast_control import ControlError, issue_voice_ice_servers


class VoiceICETests(unittest.TestCase):
    def test_optional_turn_and_short_lived_credentials(self):
        self.assertEqual(issue_voice_ice_servers('', '', 'p'), [])
        value = issue_voice_ice_servers('turn:relay.test:3478?transport=udp,turns:relay.test:5349', 'turn-secret', 'p', now=1000)[0]
        self.assertTrue(value['username'].startswith('4600:'))
        expected = base64.b64encode(hmac.new(b'turn-secret', value['username'].encode(), hashlib.sha1).digest()).decode()
        self.assertEqual(value['credential'], expected)
        self.assertNotEqual(value['credential'], 'turn-secret')
        self.assertNotEqual(value['credential'], issue_voice_ice_servers('turn:relay.test', 'turn-secret', 'other', now=1000)[0]['credential'])

    def test_incomplete_turn_configuration_fails_closed(self):
        for urls, secret in [('turn:relay.test', ''), ('https://relay.test', 'secret')]:
            with self.assertRaises(ControlError):
                issue_voice_ice_servers(urls, secret, 'p')
