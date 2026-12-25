// What the bar's menu offers a selection, and what it refuses: the actions that would write under a
// read-only library's root are still on the menu, greyed, and say why.
import { afterEach, expect, test } from 'bun:test';
import { runInAction } from 'mobx';
import { useEffect } from 'react';
import { type Library } from '../../../../../../src/schemas/libraries';
import { type PhotoSummary } from '../../../../../../src/schemas/photos';
import { type Shoot } from '../../../../../../src/schemas/shoots';
import { registerDom } from '../../../../test_dom';
import { pairedPeer } from '../../../replication/tests/peer_fixture';

registerDom();
const { act, cleanup, fireEvent, render, screen } = await import('@testing-library/react');
const { MemoryRouter } = await import('react-router-dom');
const { BulkBar } = await import('../bulk_bar');
const {
  StoresProvider,
  useLibrariesStore,
  useListingStore,
  useMarksStore,
  useReplicationStore,
  useShootsStore,
} = await import('../../../../app/stores_context');
const { SelectionRanges } = await import('../../selection');
const { compositesApi } = await import('../../../../api/composites');

afterEach(cleanup);

function shoot(id: string, name: string): Shoot {
  return {
    id,
    parent_id: null,
    library_id: 'lib',
    folder_path: name,
    name,
    description: null,
    banner_photo_id: null,
    ordering: 'taken_asc',
    photo_count: 1,
    is_hidden: false,
    hidden_directly: false,
  };
}

const DAWN = { kind: 'shoot', id: 'dawn', name: 'Dawn' } as const;

function Seed({
  readOnly,
  synced,
  photos,
  finished,
}: {
  readOnly: boolean;
  synced: boolean;
  photos: number;
  /** How many of them, from the first, are not RAWs. */
  finished: number;
}): null {
  const libraries = useLibrariesStore();
  const listing = useListingStore();
  const marks = useMarksStore();
  const shoots = useShootsStore();
  const replication = useReplicationStore();
  useEffect(() => {
    runInAction(() => {
      if (synced) replication.peersByLibrary = new Map([['lib', [pairedPeer()]]]);
      libraries.libraries = [{ id: 'lib', name: 'Reef', read_only: readOnly } as Library];
      shoots.shoots = [shoot('dawn', 'Dawn'), shoot('dusk', 'Dusk')];
      listing.source = { kind: 'shoot', shootId: DAWN.id };
      listing.total = photos;
      listing.rows = new Map(
        Array.from({ length: photos }, (_, at) => {
          const row: Partial<PhotoSummary> = {
            id: `p${at + 1}`,
            library_id: 'lib',
            shoot_id: 'dawn',
            stack_size: 1,
            is_raw: at >= finished,
          };
          return [at, row as PhotoSummary] as const;
        }),
      );
      marks.selection = SelectionRanges.of(0, photos - 1);
    });
  }, [libraries, listing, marks, shoots, replication, readOnly, synced, photos, finished]);
  return null;
}

async function openMenu(
  readOnly: boolean,
  synced = false,
  photos = 1,
  finished = 0,
): Promise<void> {
  render(
    <MemoryRouter>
      <StoresProvider>
        <Seed readOnly={readOnly} synced={synced} photos={photos} finished={finished} />
        <BulkBar collection={DAWN} />
      </StoresProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  });
}

test('filing into and out of a shoot is greyed on a read-only library, and says why', async () => {
  await openMenu(true);
  for (const name of ['Move to another shoot', 'Remove from Dawn']) {
    const item = screen.getByRole('menuitem', { name });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.getAttribute('aria-description')).toBe(
      'Turn off read-only mode to use this action',
    );
  }
});

test('one photo is not a panorama, and the row says so', async () => {
  await openMenu(false);
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Merge photos' }));
  });
  const item = screen.getByRole('menuitem', { name: 'To panorama' });
  expect(item.getAttribute('aria-disabled')).toBe('true');
  expect(item.getAttribute('aria-description')).toBe('Select at least 2 photos');
});

test('one photo is no burst to merge', async () => {
  await openMenu(false);
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Merge photos' }));
  });
  for (const name of ['Reduce noise', 'Increase resolution']) {
    expect(screen.getByRole('menuitem', { name }).getAttribute('aria-disabled')).toBe('true');
  }
});

test('photos that are not RAWs are offered every merge that can read them', async () => {
  const refusals = async (finished: number): Promise<(string | null)[]> => {
    await openMenu(false, false, 2, finished);
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Merge photos' }));
    });
    const names = ['Take best parts', 'Reduce noise', 'Increase resolution', 'Bracket'];
    const said = names.map((name) => {
      const item = screen.getByRole('menuitem', { name });
      return item.getAttribute('aria-disabled') === 'true'
        ? item.getAttribute('aria-description')
        : null;
    });
    cleanup();
    return said;
  };
  const needsRaw = 'Only works with RAW photos';
  expect(await refusals(0)).toEqual([null, null, null, 'Select 1 bracket stack']);
  expect(await refusals(2)).toEqual([null, null, needsRaw, needsRaw]);
  expect(await refusals(1)).toEqual([
    null,
    "Reduce noise can't mix RAW photos with other formats",
    needsRaw,
    needsRaw,
  ]);
});

test('Reduce noise merges a burst at 1x and Increase resolution at 2x', async () => {
  const merge = compositesApi.mergeBurst;
  const asked: number[] = [];
  compositesApi.mergeBurst = (_, scale) => {
    asked.push(scale);
    return new Promise(() => {});
  };
  try {
    for (const name of ['Reduce noise', 'Increase resolution']) {
      await openMenu(false, false, 2);
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Merge photos' }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name }));
      });
      cleanup();
    }
  } finally {
    compositesApi.mergeBurst = merge;
  }
  expect(asked).toEqual([1, 2]);
});

test('removing a local copy is under Sync, and only in a synced library', async () => {
  await openMenu(false);
  expect(screen.queryByRole('menuitem', { name: 'Sync' })).toBeNull();
  cleanup();

  await openMenu(false, true);
  expect(screen.queryByRole('button', { name: /Remove local copy/ })).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sync' }));
  });
  expect(screen.getByRole('menuitem', { name: 'Remove local copy (kept on Laptop)' })).toBeTruthy();
});

test('a writable library offers both', async () => {
  await openMenu(false);
  for (const name of ['Move to another shoot', 'Remove from Dawn']) {
    const item = screen.getByRole('menuitem', { name });
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
    expect(item.getAttribute('aria-description')).toBeNull();
  }
});
