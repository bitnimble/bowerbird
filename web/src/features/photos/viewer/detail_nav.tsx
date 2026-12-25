import * as stylex from '@stylexjs/stylex';
import {
  AppWindow,
  ArrowLeft,
  Bug,
  Camera,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileImage,
  FileScan,
  FileType,
  FolderOpen,
  GalleryThumbnails,
  HardDriveDownload,
  Image,
  Info,
  Layers,
  Layers2,
  ListRestart,
  Maximize,
  Maximize2,
  RefreshCw,
  Redo2,
  RotateCcw,
  RotateCw,
  Share2,
  Trash2,
  Undo2,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { Link, useNavigate } from 'react-router-dom';
import { type ViewerRendition } from '../../../../../src/schemas/settings';
import { canOpenOriginalWith, canRevealFile, opensWithAMenu } from '../../../api/transport';
import { useIsMobile, useIsTouch } from '../../../app/device';
import {
  useLibrariesStore,
  useListingStore,
  usePresenters,
  useReplicationStore,
  useViewerStore,
} from '../../../app/stores_context';
import { Button } from '../../../ui/button';
import { CLEARS_CAPTION_BUTTONS } from '../../../ui/caption_buttons';
import { ICON } from '../../../ui/icon';
import { menuSection, type MenuSection } from '../../../ui/menu_section';
import { menuStyles } from '../../../ui/menu_styles';
import type { Option } from '../../../ui/option';
import { OverflowMenu } from '../../../ui/overflow_menu';
import { ShowSidebarButton } from '../../../ui/page';
import { DRAGS_WINDOW } from '../../../ui/title_bar';
import { Row, Spacer } from '../../../ui/row';
import { BarText, textSection, useFolded } from '../../../ui/fold';
import { SendToFrameTv } from '../../frame_tv/send_to_frame_tv';
import { EditToolbar } from '../../raw_edit/edit_tools';
import { EditToolsStrings } from '../../raw_edit/edit_tools.strings';
import type { EditStore } from '../../raw_edit/edit/edit_store';
import type { LoupeStore } from '../../raw_edit/loupe/loupe_store';
import type { RawEditPresenter } from '../../raw_edit/stage/raw_edit_presenter';
import type { StageStore } from '../../raw_edit/stage/stage_store';
import { bugReporter } from '../../feedback/report_bug';
import { ReportBugStrings } from '../../feedback/report_bug_dialog.strings';
import type { SoftProof } from '../../raw_edit/proof/soft_proof';
import { SoftProofMenu, softProofOptions } from '../../raw_edit/proof/soft_proof_menu';
import { SoftProofMenuStrings } from '../../raw_edit/proof/soft_proof_menu.strings';
import { BulkBarStrings } from '../grid/bulk_bar.strings';
import type { PhotosPresenter } from '../photos_presenter';
import { isComposite, mergeEditPath, triagePath } from '../photos_store';
import type { ViewerStore } from './viewer_store';
import { renditionLabel } from '../renditions';
import { DetailRating } from './detail_rating';
import type { DetailMode } from './detail_mode';
import { confirmResetAll, editOption, fetchOriginalThenEdit } from './edit_option';
import { nameOf, useStep } from './detail_navigation';
import { PhotoDetailStrings } from './photo_detail_page.strings';
import { styles } from './photo_detail_page.stylex';
import { PhotoStageStrings } from './photo_stage.strings';
import { PhotoTriage } from './detail_triage';

// Renditions of the same frame rather than commands: each is built once and
// cached, so these read as "which one am I looking at", not "rebuild it now".
// Every one stays on offer whichever is showing, including the step back down to
// the camera's own pictures: comparing a render against them is a reason to switch.
const RENDITIONS: Option<ViewerRendition>[] = [
  { value: 'camera', label: renditionLabel('camera'), icon: <Camera size={ICON} />, hint: 'U' },
  {
    value: 'embedded',
    label: renditionLabel('embedded'),
    icon: <FileImage size={ICON} />,
    hint: 'I',
  },
  { value: 'full', label: renditionLabel('full'), icon: <Image size={ICON} />, hint: 'O' },
  { value: 'max', label: renditionLabel('max'), icon: <Maximize2 size={ICON} />, hint: 'P' },
];

// Three ways a photograph leaves: the picture on screen into whatever else is on the device,
// the file the camera wrote, taken away or opened in another app, and everything else through
// the export dialog. The renditions are not offered as downloads - they are the viewer's own
// working copies at the viewer's own settings, where an export is a question with eight answers.
// The share is the exception, and only because sharing is a gesture about the picture in front
// of the reader.
type Send = 'share' | 'original' | 'openWith' | 'reveal' | 'export';

const DOWNLOADS: Option<Send>[] = [
  { value: 'share', label: PhotoDetailStrings.share(), icon: <Share2 size={ICON} /> },
  {
    value: 'original',
    label: PhotoDetailStrings.downloadOriginal(),
    icon: <FileType size={ICON} />,
  },
  {
    value: 'openWith',
    label: PhotoDetailStrings.openWith(),
    icon: <AppWindow size={ICON} />,
    keepsMenuOpen: typeof navigator !== 'undefined' && opensWithAMenu(),
  },
  {
    value: 'reveal',
    label: PhotoDetailStrings.openContainingFolder(),
    icon: <FolderOpen size={ICON} />,
  },
  {
    value: 'export',
    label: BulkBarStrings.exportPhotos(),
    icon: <HardDriveDownload size={ICON} />,
  },
];

// No share sheet on most desktop browsers, and a row that does nothing when pressed is worse
// than one that is not offered - the same answer `document.fullscreenEnabled` gets below. Read
// once: what a browser can do does not change under the reader.
const SHAREABLE = typeof navigator !== 'undefined' && typeof navigator.canShare === 'function';
const OPENS_WITH = typeof navigator !== 'undefined' && canOpenOriginalWith();

function sendable(option: Option<Send>, composite: boolean): boolean {
  if (option.value === 'share') return SHAREABLE;
  // A composite has no file of its own.
  if (option.value === 'original') return !composite;
  if (option.value === 'openWith') return OPENS_WITH && !composite;
  if (option.value === 'reveal') return canRevealFile() && !composite;
  return true;
}

type ViewAction = 'fullscreen' | 'rotateLeft' | 'rotateRight' | 'filmstrip';

const VIEW_ACTIONS: Option<ViewAction>[] = [
  {
    value: 'fullscreen',
    label: PhotoStageStrings.fullscreen(),
    icon: <Maximize size={ICON} />,
    hint: 'F',
  },
];

const ROTATE_ACTIONS: Option<ViewAction>[] = [
  { value: 'rotateLeft', label: EditToolsStrings.rotateLeft(), icon: <RotateCcw size={ICON} /> },
  { value: 'rotateRight', label: EditToolsStrings.rotateRight(), icon: <RotateCw size={ICON} /> },
];

type EditAction = 'undo' | 'redo' | 'cameraMatch' | 'resetAll';

type Action = 'editMerge' | 'metadata' | 'rerender' | 'hide' | 'delete';

// Greyed out rather than absent where a library serves the camera's JPEG: there is
// no render of its own to remake.
function actions({
  rerendering,
  renders,
  hidden,
  merged,
}: {
  rerendering: boolean;
  renders: boolean;
  /** Whether this photograph is already put away, which is which way the one hide row points. */
  hidden: boolean;
  /** A row composed out of others, which is the only kind that has a merge to go back into. */
  merged: boolean;
}): Option<Action>[] {
  return [
    // Offered for any composite, panorama included: which kind of recipe this is is the merge
    // page's own question, and it answers it by failing to load with the server's reason rather
    // than by a field the viewer would have to carry.
    ...(merged
      ? [
          {
            value: 'editMerge' as const,
            label: PhotoDetailStrings.editMerge(),
            icon: <Layers2 size={ICON} />,
          },
        ]
      : []),
    { value: 'metadata', label: BulkBarStrings.refreshMetadata(), icon: <FileScan size={ICON} /> },
    {
      value: 'rerender',
      label: rerendering
        ? PhotoDetailStrings.rebuildingRendition()
        : PhotoDetailStrings.rebuildRendition(),
      icon: <RefreshCw size={ICON} {...stylex.props(rerendering && menuStyles.spin)} />,
      disabled: !renders || rerendering,
    },
    {
      value: 'hide',
      label: hidden ? BulkBarStrings.unhide() : BulkBarStrings.hide(),
      icon: hidden ? <Eye size={ICON} /> : <EyeOff size={ICON} />,
    },
    {
      value: 'delete',
      label: BulkBarStrings.moveToBin(),
      icon: <Trash2 size={ICON} />,
      destructive: true,
    },
  ];
}

// Where the reader can go from here, and what can be done to the photo they are
// on.
export const DetailNav = observer(function DetailNav({
  photoId,
  toolsRef,
  panelsOpen,
  onTogglePanels,
  stripOpen,
  onToggleStrip,
  editHref,
  onDone,
  proof,
  hdrOffered,
  onProof,
  onFullscreen,
  zoomRef,
  mode,
  edit,
  onRematch,
}: {
  photoId: string;
  /** Where the stage draws its zoom readout. */
  toolsRef: (slot: HTMLDivElement | null) => void;
  /** Where it draws the zoom's whole range, which is inside this bar's menu. */
  zoomRef: (slot: HTMLDivElement | null) => void;
  /** Null on a phone or touch editor, whose sheet owns the panels, and in the mockup. */
  panelsOpen: boolean | null;
  onTogglePanels: () => void;
  /**
   * Null where this bar is not what offers the strip: a phone's viewer, and the mockup. A phone's
   * editor offers it as a menu row.
   */
  stripOpen: boolean | null;
  onToggleStrip: () => void;
  /** Where Edit goes, which replaces this entry in the history rather than pushing one. */
  editHref: string;
  onDone: () => void;
  /** What the stage stands in for, and whether an HDR rendition is there to stand in for. */
  proof: SoftProof;
  hdrOffered: boolean;
  onProof: (proof: SoftProof) => void;
  onFullscreen: () => void;
  mode: DetailMode;
  /** Null until the editor's own layout effect has built the pair, one render behind `mode`. */
  edit: {
    edit: EditStore;
    stage: StageStore;
    loupe: LoupeStore;
    presenter: RawEditPresenter;
  } | null;
  /** Measures the photo again and resets the edits to that camera match. */
  onRematch: () => void;
}): JSX.Element {
  const listing = useListingStore();
  const store = useViewerStore();
  const replicationStore = useReplicationStore();
  const libraries = useLibrariesStore();
  const {
    photos,
    export: exportPhotos,
    feedback,
    frameTv,
    replication,
    confirm,
    toasts,
  } = usePresenters();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const photo = store.detailFor(photoId);
  // A composite opens its recipe's canvas with its frames unchecked: no field here says they're
  // on this device, and a missing one fails in the editor with the server's reason. Anything
  // else needs its original here or on a backup (§14.4); `photo == null` until the detail
  // arrives.
  const editable =
    isComposite(store.photoFor(photoId)) ||
    photo == null ||
    photo.has_original ||
    photo.is_offloaded;
  const editing = mode === 'edit';
  // The print mockup renders through the editor's session, so it takes the editor's chrome
  // rules - no rendition choice - while leaving the grade's own controls out.
  const previewing = mode !== 'view';
  // On `stack_id` alone, and not the grid tile's `stack_size > 1`: `stack_size`
  // is a property of a collapsed listing row, hardcoded to 1 on a detail and on a
  // band member, so the tile's condition would hide this on every route that
  // actually reaches the viewer from a stack. A stack has two or more members by
  // construction (§19.6).
  // Under the same collection the viewer is, so the way back out of a triage
  // session lands in the grid the reader entered it from.
  const stackPath =
    previewing || photo?.stack_id == null ? null : triagePath(photo.stack_id, listing.source);
  // A row composed rather than imported has no path to show, so the bar names it the way
  // every other view does rather than going blank.
  const path = photo == null ? '' : (photo.file_path ?? nameOf(store, photoId));
  const [pathFolded, pathRef] = useFolded();

  // Editing keeps the view controls and the downloads and drops the rest: which rendition
  // the viewer shows says nothing about the frame being graded, and every other action is
  // either what the reader is already doing or a way of leaving the photograph in the
  // middle of one. How the photograph is looked at is the same question in both modes, so
  // the zoom and the fullscreen are the same controls in the same place.
  const viewActions: Option<ViewAction>[] = [
    // iPhone Safari has no element fullscreen, and a row that does nothing when
    // pressed is worse than one that is not offered.
    ...(document.fullscreenEnabled ? VIEW_ACTIONS : []),
    // A turn in the mockup would rotate the photograph rather than the sheet on screen,
    // so it is not offered there.
    ...(mode === 'print'
      ? []
      : ROTATE_ACTIONS.map((option) => ({
          ...option,
          disabled: editing ? !edit?.stage.editable : !editable,
        }))),
    ...(mobile && stripOpen != null
      ? [
          {
            value: 'filmstrip' as const,
            label: PhotoDetailStrings.toggleFilmstrip(),
            icon: <GalleryThumbnails size={ICON} />,
          },
        ]
      : []),
  ];

  const undoRedo: Option<EditAction>[] = [
    {
      value: 'undo',
      label: PhotoDetailStrings.undo(),
      icon: <Undo2 size={ICON} />,
      disabled: edit == null || !edit.stage.editable || !edit.edit.canUndo,
    },
    {
      value: 'redo',
      label: PhotoDetailStrings.redo(),
      icon: <Redo2 size={ICON} />,
      disabled: edit == null || !edit.stage.editable || !edit.edit.canRedo,
    },
  ];

  const resetToCameraMatch: Option<EditAction> = {
    value: 'cameraMatch',
    label: PhotoDetailStrings.resetToCameraMatch(),
    icon: <Camera size={ICON} />,
    disabled: edit == null || !edit.stage.editable || edit.stage.cameraTone == null,
  };
  const resetAll: Option<EditAction> = {
    value: 'resetAll',
    label: PhotoDetailStrings.resetAllEdits(),
    icon: <ListRestart size={ICON} />,
    disabled: edit == null || !edit.stage.editable,
  };
  const onEditAction = async (action: EditAction): Promise<void> => {
    if (action === 'undo') return edit?.presenter.undo();
    if (action === 'redo') return edit?.presenter.redo();
    if (action === 'resetAll') {
      if (await confirmResetAll(confirm)) edit?.presenter.resetAllEdits();
      return;
    }
    const confirmed = await confirm.ask({
      title: PhotoDetailStrings.resetToCameraMatchQuestion(),
      body: PhotoDetailStrings.resetToCameraMatchWarning(),
      action: PhotoDetailStrings.reset(),
      tone: 'danger',
    });
    if (!confirmed) return;
    try {
      await edit?.presenter.forgetAnalysis();
    } catch {
      toasts.show(PhotoDetailStrings.rematchFailed());
      return;
    }
    onRematch();
  };

  const editSection = editing
    ? [
        menuSection({
          label: PhotoDetailStrings.sectionEdit(),
          // A phone's bar has no width for undo and redo beside the tools.
          options: [...(mobile ? undoRedo : []), resetToCameraMatch, resetAll],
          onSelect: (action) => void onEditAction(action),
        }),
      ]
    : [];

  const crowded = mobile
    ? [
        menuSection({
          label: SoftProofMenuStrings.softProof(),
          options: softProofOptions(proof, hdrOffered),
          onSelect: onProof,
        }),
      ]
    : [];

  const sections = [
    ...(pathFolded && !previewing && path !== '' ? [textSection(path)] : []),
    ...editSection,
    ...crowded,
    menuSection({
      label: PhotoDetailStrings.sectionView(),
      content: <div ref={zoomRef} />,
      options: viewActions,
      onSelect: (action) => {
        if (action === 'fullscreen') {
          onFullscreen();
          return;
        }
        if (action === 'filmstrip') {
          onToggleStrip();
          return;
        }
        const by = action === 'rotateLeft' ? -90 : 90;
        if (editing) edit?.presenter.turn(by);
        else void photos.turn(photoId, by);
      },
    }),
    ...(previewing
      ? []
      : [
          // Which of the three files is on screen: the comparison the detail view
          // exists for, so it leads rather than sitting under the housekeeping.
          ...renditionSections(store, photos, photoId),
          menuSection({
            label: PhotoDetailStrings.sectionActions(),
            options: actions({
              rerendering: store.buildingRendition,
              renders: store.rerenderTarget != null,
              hidden: photo?.is_hidden ?? false,
              merged: isComposite(store.photoFor(photoId)),
            }),
            onSelect: (action) => {
              if (action === 'editMerge') {
                navigate(mergeEditPath(photoId, listing.source));
                return;
              }
              if (action === 'delete') {
                void photos.deletePhotos({ photo_ids: [photoId] });
                return;
              }
              if (action === 'hide') {
                void photos.hidePhotos({ photo_ids: [photoId] }, photo?.is_hidden !== true);
                return;
              }
              if (action === 'rerender') {
                void photos.rerenderRenditions(photoId);
                return;
              }
              void photos.refreshMetadata({ photo_ids: [photoId] });
            },
          }),
          // The verdict is a press and stays in the bar; a rating is five targets, which the
          // bar has no width for beside the path. A phone rates from the sheet instead.
          ...(mobile
            ? []
            : [
                menuSection({
                  label: PhotoDetailStrings.rating(),
                  content: (
                    <DetailRating
                      photoId={photoId}
                      focusable={false}
                      style={menuStyles.sectionControl}
                    />
                  ),
                }),
              ]),
        ]),
    menuSection({
      label: PhotoDetailStrings.sectionSend(),
      content: <SendToFrameTv onSend={(tvId) => void frameTv.sendPhoto(photoId, tvId)} />,
      options: DOWNLOADS.filter((option) => sendable(option, isComposite(store.photoFor(photoId)))),
      onSelect: (form) => {
        if (form === 'share') {
          void photos.share(photoId);
          return;
        }
        if (form === 'openWith') {
          void photos.openWith(photoId);
          return;
        }
        if (form === 'reveal') {
          void photos.revealOriginal(photoId);
          return;
        }
        if (form === 'original') {
          void photos.download(photoId);
          return;
        }
        // The frame the estimate is scaled against, where the detail has landed. Null is a
        // dialog that says nothing about size rather than one that guesses at it.
        const frame =
          photo != null && photo.height > 0 ? { width: photo.width, height: photo.height } : null;
        exportPhotos.openFor({ photo_ids: [photoId] }, 1, frame);
      },
    }),
    // Here as well as in the sidebar, which the viewer hides: this is the one screen where a
    // report can carry the photograph it is about (§18.8).
    ...(bugReporter.canSend()
      ? [
          menuSection({
            label: PhotoDetailStrings.sectionHelp(),
            options: [
              {
                value: 'report' as const,
                label: ReportBugStrings.reportABug(),
                icon: <Bug size={ICON} />,
              },
            ],
            onSelect: () => feedback.openFor(photoId),
          }),
        ]
      : []),
  ];

  const editChoice = previewing
    ? null
    : editOption({
        editable,
        fetchingOriginal: replicationStore.fetching.has(photoId),
        readOnly: photo != null && libraries.byId.get(photo.library_id)?.read_only === true,
        unreachable: store.unreachable(photoId),
        editHref,
        replace: true,
      });
  const tool = edit?.loupe.tool ?? 'cursor';
  const leaveTool = (): void => edit?.presenter.setTool('cursor');

  return (
    <Row
      {...DRAGS_WINDOW}
      style={[styles.nav, editing && styles.navEditing, CLEARS_CAPTION_BUTTONS]}
      role="group"
      aria-label={PhotoDetailStrings.controls()}
    >
      <ShowSidebarButton />
      {/* The way out and the way back through the grade take the same corner: leaving is
          what the reader reaches for in either mode. */}
      {editing ? (
        <>
          <Button
            disabled={edit == null}
            onClick={() =>
              void edit?.presenter.cancel().then((restored) => {
                if (restored) onDone();
              })
            }
          >
            {PhotoDetailStrings.cancel()}
          </Button>
          {/* Inside a geometry tool this leaves the *tool*, not the editor. Same corner and
              same weight, because it is the same gesture as far as the reader is concerned -
              finish what is open - and one that closed the whole grade from under a
              half-drawn crop would be the wrong one to hit by habit. */}
          <Button variant="primary" onClick={tool === 'cursor' ? onDone : leaveTool}>
            {tool === 'crop'
              ? PhotoDetailStrings.finishCrop()
              : tool === 'perspective'
                ? PhotoDetailStrings.finishPerspective()
                : PhotoDetailStrings.done()}
          </Button>
          {!mobile &&
            undoRedo.map((option) => (
              <Button
                key={option.value}
                disabled={option.disabled}
                onClick={() =>
                  void (option.value === 'undo' ? edit?.presenter.undo() : edit?.presenter.redo())
                }
              >
                {option.icon}
                {option.label}
              </Button>
            ))}
        </>
      ) : (
        <WayBack path={path} pathRef={pathRef} />
      )}

      {editing &&
        (edit == null ? (
          <Spacer />
        ) : (
          <EditToolbar stage={edit.stage} loupe={edit.loupe} presenter={edit.presenter} />
        ))}

      <div {...stylex.props(styles.tools)} ref={toolsRef} />

      {/* Judging lives in the bar so it survives hiding the metadata column: a cull
          with the panels away is the common case, and the verdict has to stay under
          the same fingers that step between frames. */}
      {!mobile && !previewing && <PhotoTriage photoId={photoId} />}

      {stackPath != null && (
        <Button
          iconOnly={mobile}
          aria-label={PhotoDetailStrings.triageStack()}
          tooltip={PhotoDetailStrings.triageStack()}
          onClick={() => navigate(stackPath, { state: { entryPhotoId: photoId } })}
        >
          <Layers size={ICON} />
          {!mobile && PhotoDetailStrings.triageStack()}
        </Button>
      )}

      {editChoice != null && (
        <Button
          variant="primary"
          iconOnly={mobile}
          aria-label={mobile ? editChoice.label : undefined}
          tooltip={editChoice.tooltip}
          disabled={editChoice.disabled}
          // Hoverable while disabled, so the tooltip can say why, and focused through the fetch.
          focusableWhenDisabled
          render={editChoice.link}
          onClick={
            editChoice.link != null
              ? undefined
              : () =>
                  void fetchOriginalThenEdit(replication, photoId, () => {
                    if (store.open?.id === photoId) navigate(editHref, { replace: true });
                  })
          }
        >
          {editChoice.icon}
          {!mobile && editChoice.label}
        </Button>
      )}

      {!mobile && <SoftProofMenu value={proof} hdrOffered={hdrOffered} onChange={onProof} />}

      {stripOpen != null && !mobile && <StripToggle open={stripOpen} onToggle={onToggleStrip} />}

      {panelsOpen != null && <PanelsToggle open={panelsOpen} onToggle={onTogglePanels} />}

      {/* Keyed on the mode: the three modes are one mounted page, so a menu left open as the
          editor opens would otherwise still be open over it. */}
      <OverflowMenu key={mode} hotkey label={PhotoDetailStrings.more()} sections={sections} />
    </Row>
  );
});

/** The bar with nothing that changes the photograph or sends it anywhere: a television's. */
export const ViewOnlyNav = observer(function ViewOnlyNav({
  photoId,
  toolsRef,
  panelsOpen,
  onTogglePanels,
}: {
  photoId: string;
  toolsRef: (slot: HTMLDivElement | null) => void;
  panelsOpen: boolean;
  onTogglePanels: () => void;
}): JSX.Element {
  const store = useViewerStore();
  const { photos } = usePresenters();
  const photo = store.detailFor(photoId);
  const path = photo == null ? '' : (photo.file_path ?? nameOf(store, photoId));
  const [pathFolded, pathRef] = useFolded();

  return (
    <Row style={styles.nav} role="group" aria-label={PhotoDetailStrings.controls()}>
      <WayBack path={path} pathRef={pathRef} />
      <div {...stylex.props(styles.tools)} ref={toolsRef} />
      <PanelsToggle open={panelsOpen} onToggle={onTogglePanels} />
      <OverflowMenu
        label={PhotoDetailStrings.more()}
        sections={[
          ...(pathFolded && path !== '' ? [textSection(path)] : []),
          ...renditionSections(store, photos, photoId),
        ]}
      />
    </Row>
  );
});

/** None where the photo has no rendition to choose between. */
function renditionSections(
  store: ViewerStore,
  photos: PhotosPresenter,
  photoId: string,
): MenuSection[] {
  const choices = store.renditionChoices(photoId);
  const renditions = RENDITIONS.filter((option) => choices.includes(option.value));
  if (renditions.length === 0) return [];
  return [
    menuSection({
      label: PhotoDetailStrings.sectionRendition(),
      options: renditions.map((option) => ({
        ...option,
        label: renditionLabel(option.value, store.photoFor(photoId)),
        active: option.value === store.frameOf(photoId).rendition,
      })),
      onSelect: (rendition) => void photos.chooseRendition(photoId, rendition),
    }),
  ];
}

const WayBack = observer(function WayBack({
  path,
  pathRef,
}: {
  path: string;
  pathRef: (element: Element | null) => void;
}): JSX.Element {
  const store = useViewerStore();
  const { photos } = usePresenters();
  const step = useStep();
  const touch = useIsTouch();
  // The grid this photo was opened from - the shoot, the album, the Bin - rather
  // than always the library.
  const back = store.openedFrom;

  return (
    <>
      {/* Still a link, so it can be opened in a tab of its own; the cursor is put
          on this photo on the way out so the grid comes back to it. */}
      <Button render={<Link to={back.path} />} onClick={photos.focusOpenPhoto}>
        <ArrowLeft size={ICON} />
        {back.label}
      </Button>
      {!touch && (
        <>
          <Button
            iconOnly
            aria-label={PhotoDetailStrings.previousPhoto()}
            disabled={store.prevPhotoId == null}
            onClick={() => step('prev')}
          >
            <ChevronLeft size={ICON} />
          </Button>
          <Button
            iconOnly
            aria-label={PhotoDetailStrings.nextPhoto()}
            disabled={store.nextPhotoId == null}
            onClick={() => step('next')}
          >
            <ChevronRight size={ICON} />
          </Button>
        </>
      )}
      <BarText ref={pathRef} shrinks>
        {path}
      </BarText>
    </>
  );
});

export function StripToggle({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <Button
      iconOnly
      variant={open ? 'primary' : 'default'}
      aria-label={open ? PhotoDetailStrings.hideFilmstrip() : PhotoDetailStrings.showFilmstrip()}
      aria-expanded={open}
      onClick={onToggle}
    >
      <GalleryThumbnails size={ICON} />
    </Button>
  );
}

export function PanelsToggle({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <Button
      iconOnly
      variant={open ? 'primary' : 'default'}
      aria-label={open ? PhotoDetailStrings.hideMetadata() : PhotoDetailStrings.showMetadata()}
      aria-expanded={open}
      onClick={onToggle}
    >
      <Info size={ICON} />
    </Button>
  );
}
