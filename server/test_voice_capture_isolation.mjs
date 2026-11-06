import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const policy = require('./screego/deploy/web-share-audio.js');
test('deployed policy matches source and removes cross-channel track shutdown', async () => {
    assert.equal(await readFile(new URL('./web_share_audio_policy.js',import.meta.url),'utf8'),
        await readFile(new URL('./screego/deploy/web-share-audio.js',import.meta.url),'utf8'));
    assert.equal(policy.enforceVoiceIsolation, undefined);
});
