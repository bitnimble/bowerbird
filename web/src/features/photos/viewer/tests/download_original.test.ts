import { afterEach, beforeEach, expect, test } from 'bun:test';
import { registerDom } from '../../../../test_dom';
import { ToastsPresenter } from '../../../toasts/toasts_presenter';
import { ToastsStore } from '../../../toasts/toasts_store';
import { ListingStore } from '../../grid/listing_store';
import { StacksStore } from '../../grid/stacks_store';
import { PhotosPresenterStrings } from '../../photos_presenter.strings';
import { ViewerStore } from '../viewer_store';

registerDom();
const { SharePresenter } = await import('../share_presenter');

const realFetch = globalThis.fetch;
const agent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
let toasts: ToastsStore;

beforeEach(() => {
  toasts = new ToastsStore();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Reflect.deleteProperty(globalThis, '__TAURI__');
  if (agent == null) Reflect.deleteProperty(navigator, 'userAgent');
  else Object.defineProperty(navigator, 'userAgent', agent);
});

const presenter = (): InstanceType<typeof SharePresenter> => {
  const stacks = new StacksStore();
  const viewer = new ViewerStore(new ListingStore(stacks), stacks);
  return new SharePresenter(viewer, new ToastsPresenter(toasts));
};
const shown = (): string[] => toasts.toasts.map((toast) => toast.message);

function onAPhone(
  folder: { kind: string; path?: string },
  answer: () => Promise<unknown>,
): { command: string; args: unknown }[] {
  const calls: { command: string; args: unknown }[] = [];
  Object.defineProperty(navigator, 'userAgent', { value: 'Android 16', configurable: true });
  Object.defineProperty(globalThis, '__TAURI__', {
    value: {
      core: {
        invoke: (command: string, args: unknown) => {
          if (command === 'pick_export_folder') return Promise.resolve(folder);
          calls.push({ command, args });
          return answer();
        },
      },
    },
    configurable: true,
  });
  return calls;
}

test('a refused download says so and leaves the app on screen', async () => {
  const methods: (string | undefined)[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    methods.push(init?.method);
    return Promise.resolve(new Response(null, { status: 404 }));
  }) as unknown as typeof fetch;
  const before = window.location.href;

  await presenter().download('p0');

  expect(methods).toEqual(['HEAD']);
  expect(window.location.href).toBe(before);
  expect(shown()).toEqual([PhotosPresenterStrings.downloadFailed()]);
});

test('a phone saves the original into the folder picked and says which', async () => {
  const path = 'content://com.android.externalstorage.documents/tree/primary%3ATrip';
  const calls = onAPhone({ kind: 'picked', path }, () => Promise.resolve('Trip/DSC1.ARW'));
  await presenter().download('p0');
  expect(calls).toEqual([{ command: 'save_original', args: { photoId: 'p0', folder: path } }]);
  expect(shown()).toEqual(['Original saved to Trip']);
});

test('a device with no folder picker saves among its own pictures', async () => {
  const calls = onAPhone({ kind: 'unsupported' }, () =>
    Promise.resolve('Pictures/Bowerbird/DSC1.ARW'),
  );
  await presenter().download('p0');
  expect(calls).toEqual([{ command: 'save_original', args: { photoId: 'p0', folder: null } }]);
  expect(shown()).toEqual(['Original saved to Pictures/Bowerbird']);
});

test('a second press while the picker opens saves nothing twice', async () => {
  const calls = onAPhone({ kind: 'picked', path: 'content://trip' }, () =>
    Promise.resolve('Trip/DSC1.ARW'),
  );
  const pressed = presenter();
  await Promise.all([pressed.download('p0'), pressed.download('p0')]);
  expect(calls).toHaveLength(1);
  await pressed.download('p0');
  expect(calls).toHaveLength(2);
});

test('dismissing the folder picker saves nothing and says nothing', async () => {
  const calls = onAPhone({ kind: 'dismissed' }, () => Promise.reject('unasked'));
  await presenter().download('p0');
  expect(calls).toEqual([]);
  expect(shown()).toEqual([]);
});

test('a phone that could not save it is not shown why in the shell’s words', async () => {
  onAPhone({ kind: 'unsupported' }, () => Promise.reject('p0 has no file of its own'));
  await presenter().download('p0');
  expect(shown()).toEqual([PhotosPresenterStrings.downloadFailed()]);
});
