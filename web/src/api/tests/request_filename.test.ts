import { expect, test } from 'bun:test';
import { filenameFrom } from '../request';

test('a file keeps the name the server gave it, in any script', () => {
  expect(filenameFrom('attachment; filename="DSC02981.ARW"')).toBe('DSC02981.ARW');
  expect(
    filenameFrom(`attachment; filename="__.CR3"; filename*=UTF-8''%E5%86%99%E7%9C%9F.CR3`),
  ).toBe('写真.CR3');
  expect(filenameFrom('attachment')).toBeNull();
});
