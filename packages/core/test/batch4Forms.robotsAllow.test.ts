import { expect, it } from 'vitest';
import { robotsAllows } from '../src/marketing/robotsAllows.js';

const no = (path: string) => ({ allow: false, path });
const yes = (path: string) => ({ allow: true, path });
it('lets the longest matching rule decide, and allow win a tie', () => {
  expect(robotsAllows([], '/a')).toBe(true);
  expect(robotsAllows([no('/')], '/a')).toBe(false);
  expect(robotsAllows([no('/'), yes('/shop')], '/shop/tea')).toBe(true);
  expect(robotsAllows([yes('/shop'), no('/shop/tea')], '/shop/tea')).toBe(false);
  expect(robotsAllows([no('/a'), yes('/a')], '/a')).toBe(true);
  expect(robotsAllows([no('/a')], '/b/a')).toBe(true);
});
it('knows * and $, and treats other signs as plain letters', () => {
  expect(robotsAllows([no('/*.pdf$')], '/x/menu.pdf')).toBe(false);
  expect(robotsAllows([no('/*.pdf$')], '/x/menu.pdf?v=2')).toBe(true);
  expect(robotsAllows([no('/*?sort=')], '/list?sort=up')).toBe(false);
  expect(robotsAllows([no('/a.b')], '/aXb')).toBe(true);
  expect(robotsAllows([no('/a+(b')], '/a+(b/c')).toBe(false);
});
it('stays quick with a rule made to be slow', () => {
  const at = Date.now();
  expect(robotsAllows([no(`/${'*a'.repeat(40)}$`)], `/${'a'.repeat(3000)}b`)).toBe(true);
  expect(Date.now() - at).toBeLessThan(2000);
});
