import {createRequire} from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const {enforceVoiceIsolation} = require('./screego/deploy/web-share-audio.js');

test('voice stops original capture audio while retaining video and microphone', () => {
    let stopped = 0;
    const audio = {stop: () => stopped++};
    const video = {stop: () => assert.fail('video stopped')};
    const microphone = {stop: () => assert.fail('microphone stopped')};
    const tracks = [audio, video];
    const stream = {getAudioTracks: () => tracks.filter(t => t === audio), removeTrack: t => tracks.splice(tracks.indexOf(t), 1)};
    assert.equal(enforceVoiceIsolation(stream, false), stream);
    assert.equal(stopped, 0);
    enforceVoiceIsolation(stream, true);
    assert.equal(stopped, 1);
    assert.deepEqual(tracks, [video]);
    assert.ok(microphone);
    enforceVoiceIsolation(stream, true);
    assert.equal(stopped, 1);
});
