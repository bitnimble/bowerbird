import { expect, it } from 'bun:test';
import { attachment } from '../file_response';

it('names a file in ASCII, with its real name encoded beside it where they differ', () => {
  expect(attachment('a"b.ARW')).toBe('attachment; filename="ab.ARW"');
  expect(attachment("Café (1)'s.ARW")).toBe(
    `attachment; filename="Caf_ (1)'s.ARW"; filename*=UTF-8''Caf%C3%A9%20%281%29%27s.ARW`,
  );
});

it('answers with a name no header could hold raw', () => {
  const headers = new Headers({ 'Content-Disposition': attachment('写真.CR3') });
  expect(headers.get('Content-Disposition')).toBe(
    `attachment; filename="__.CR3"; filename*=UTF-8''%E5%86%99%E7%9C%9F.CR3`,
  );
});
