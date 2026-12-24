import { expect, it } from 'vitest';
import { mayFollowTo } from '../src/connections/calendarHost.js';

it('only sends the calendar password to the server that was typed in, or its own family', () => {
  const yes = (a: string, b: string) => {
    expect([a, b, mayFollowTo(a, b)]).toEqual([a, b, true]);
  };
  const no = (a: string, b: string) => {
    expect([a, b, mayFollowTo(a, b)]).toEqual([a, b, false]);
  };
  yes('caldav.icloud.com', 'caldav.icloud.com');
  yes('caldav.icloud.com', 'p42-caldav.icloud.com');
  yes('CalDAV.iCloud.com', 'P42-caldav.icloud.com');
  yes('example.com', 'dav.example.com');
  yes('dav.example.co.uk', 'example.co.uk');
  yes('calendar.example.com', 'files.example.com');
  no('caldav.icloud.com', 'icloud.com.evil.example');
  no('caldav.icloud.com', 'evilicloud.com');
  no('example.co.uk', 'other.co.uk');
  no('shop.example.com', 'other.example.com');
  no('dav.com', 'other.com');
  no('dav.co.uk', 'other.co.uk');
});
