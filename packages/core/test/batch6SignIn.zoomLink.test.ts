import { expect, it } from 'vitest';
import { zoomMeetingOf } from '../src/connections/zoomLink.js';

it('finds the meeting or webinar in a Zoom link', () => {
  expect(zoomMeetingOf('https://us02web.zoom.us/j/81234567890?pwd=abc')).toEqual({
    kind: 'meetings',
    id: '81234567890',
  });
  expect(zoomMeetingOf('https://zoom.us/w/987654321')).toEqual({
    kind: 'webinars',
    id: '987654321',
  });
  expect(zoomMeetingOf('https://us02web.zoom.us/webinar/register/WN_abc')).toBeNull();
  expect(zoomMeetingOf('https://zoom.us.evil.example/j/81234567890')).toBeNull();
  expect(zoomMeetingOf('https://notzoom.us/j/81234567890')).toBeNull();
  expect(zoomMeetingOf('http://zoom.us/j/81234567890')).toBeNull();
  expect(zoomMeetingOf('https://zoom.us/j/812/../../v2')).toBeNull();
  expect(zoomMeetingOf('https://zoom.us/j/12')).toBeNull();
  expect(zoomMeetingOf('not a link')).toBeNull();
});
