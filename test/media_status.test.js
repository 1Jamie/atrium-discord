'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
if (!process.env.ATRIUM_ROOT) process.env.ATRIUM_ROOT = '/home/autumn/src/atrium';
const { parseWpctlMediaStatus } = require('../host');

test('parseWpctlMediaStatus detects idle, VC, and screen sharing cleanly', () => {
  const idle = `
PipeWire 'pipewire-0'
Audio
 ├─ Sinks:
 │  *   67. Ryzen HD Audio [vol: 1.00]
 └─ Streams:

Video
 └─ Streams:
`;
  assert.deepEqual(parseWpctlMediaStatus(idle), { inVc: false, screenSharing: false });

  const vcAndShare = `
Audio
 ├─ Sinks:
 │  *   67. Ryzen HD Audio
 └─ Streams:
        140. WEBRTC VoiceEngine
             141. input_FL        > Ryzen HD Audio:capture_FL [active]

Video
 └─ Streams:
        155. xdg-desktop-portal
             156. capture_1       > vesktop:input_1 [active]
`;
  assert.deepEqual(parseWpctlMediaStatus(vcAndShare), { inVc: true, screenSharing: true });
});
