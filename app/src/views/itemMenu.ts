// Context menu for one or more downloads (right-click, "…" button).

import { actions } from "../lib/actions";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { GIF_MAX_SECONDS, kindByName, PRESETS, presetLabel, quickTargets, TARGET_NAMES } from "../lib/media";
import { canPause, canResume, displayName } from "../lib/present";
import { useApp } from "../lib/store";
import { mediaPath, openReupStudio, openTools, quickConvert } from "../lib/tools";
import { attempt, type MenuEntry, useUi } from "../lib/ui";
import { propertiesLabel, showInFolderLabel } from "../lib/platform";

export function itemMenu(ids: string[]): MenuEntry[] {
  const st = useApp.getState();
  const list = ids.map((id) => st.items[id]).filter(Boolean);
  if (!list.length) return [];
  const one = list.length === 1 ? list[0] : null;
  const ui = useUi.getState();
  const trash = list.every((i) => i.trashed);

  if (trash) {
    return [
      { label: t("Restore"), icon: "retry", onSelect: () => actions.restore(ids) },
      { separator: true },
      { label: t("Delete permanently…"), icon: "delete", danger: true, kbd: "Del", onSelect: () => ui.openDialog({ kind: "delete", ids, trash: true }) },
    ];
  }

  const done = one?.status === "completed";
  const inQueue = list.some((i) => i.queueId);
  const queueEntries: MenuEntry[] = [
    ...st.queues.map((q) => ({
      label: displayName(q.name),
      checked: list.every((i) => i.queueId === q.id),
      onSelect: () => actions.moveToQueue(ids, q.id),
    })),
    { separator: true },
    { label: t("Remove from queue"), disabled: !inQueue, onSelect: () => actions.moveToQueue(ids, null) },
  ];
  const categoryEntries: MenuEntry[] = st.categories.map((c) => ({
    label: displayName(c.name),
    checked: list.every((i) => i.category === c.id),
    onSelect: () => actions.moveToCategory(ids, c.id),
  }));

  // A finished picture, song or video: convert it, or make it smaller for a size limit.
  const media = mediaPath(one);
  const batchVideoPaths = list.map((i) => kindByName(i.fileName) === "video" ? mediaPath(i) : null)
    .filter((path): path is string => path != null);
  const isVideo = one ? kindByName(one.fileName) === "video" : false;
  const reupOutputs = one?.reupOutputs ?? [];
  const tools: MenuEntry[] =
    media && one
      ? [
          { separator: true },
          ...(isVideo
            ? [
                {
                  label: t("Reup Studio…"),
                  icon: "video" as const,
                  onSelect: () => openReupStudio(media),
                },
                {
                  label: t("Reup tag"),
                  icon: "tag" as const,
                  submenu: [
                    {
                      label: t("Not processed"),
                      checked: !one.reupStatus || one.reupStatus === "none",
                      onSelect: () => void attempt(api.setReupStatus(ids, "none"), t("Could not change the download")),
                    },
                    {
                      label: t("Reup · Reels"),
                      checked: one.reupStatus === "reels",
                      onSelect: () => void attempt(api.setReupStatus(ids, "reels"), t("Could not change the download")),
                    },
                    {
                      label: t("Reup · Full"),
                      checked: one.reupStatus === "full",
                      onSelect: () => void attempt(api.setReupStatus(ids, "full"), t("Could not change the download")),
                    },
                    {
                      label: t("Reup processed"),
                      checked: one.reupStatus === "both",
                      onSelect: () => void attempt(api.setReupStatus(ids, "both"), t("Could not change the download")),
                    },
                    ...(reupOutputs.length > 0
                      ? [
                          { separator: true as const },
                          ...reupOutputs.slice(-5).map((outPath) => ({
                            label: outPath.split(/[\\/]/).pop() ?? outPath,
                            icon: "folder-open" as const,
                            onSelect: () => void attempt(api.revealPath(outPath), t("Could not open the folder")),
                          })),
                        ]
                      : []),
                  ],
                },
              ]
            : []),
          {
            label: t("Convert to"),
            icon: "convert",
            submenu: [
              ...quickTargets(one.fileName)
                // A GIF only for short clips (when the length is known).
                .filter((x) => x !== "gif" || (one.media?.duration ?? 0) <= GIF_MAX_SECONDS)
                .map((x) => ({ label: TARGET_NAMES[x], onSelect: () => void quickConvert(one, x) })),
              { separator: true },
              { label: t("More…"), onSelect: () => openTools({ tab: "convert", paths: [media] }) },
            ],
          },
          {
            label: t("Make smaller"),
            icon: "shrink",
            submenu: [
              ...PRESETS.map((p) => ({ label: presetLabel(p.id), onSelect: () => openTools({ tab: "shrink", paths: [media], preset: p.id }) })),
              { separator: true },
              { label: t("Custom size…"), onSelect: () => openTools({ tab: "shrink", paths: [media], preset: "custom" }) },
            ],
          },
        ]
      : [];

  return [
    { label: t("Open"), icon: "open-file", kbd: "Enter", disabled: !done, onSelect: () => one && actions.open(one.id) },
    { label: showInFolderLabel(), icon: "folder-open", disabled: !one, onSelect: () => one && actions.reveal(one.id) },
    ...tools,
    ...(list.length > 1 && batchVideoPaths.length > 0 ? [{
      label: t("Edit {count} videos in Reup Studio", { count: batchVideoPaths.length }),
      icon: "video" as const,
      onSelect: () => openReupStudio(batchVideoPaths[0], batchVideoPaths),
    }] : []),
    { separator: true },
    { label: t("Resume"), icon: "resume", disabled: !list.some((i) => canResume(i.status) || i.status === "queued"), onSelect: () => actions.resume(ids) },
    { label: t("Pause"), icon: "pause", kbd: "Space", disabled: !list.some((i) => canPause(i.status)), onSelect: () => actions.pause(ids) },
    {
      label: t("Download again"),
      icon: "download-again",
      // Starting over replaces a finished file that's still on disk: ask first, then.
      onSelect: () => (list.some((i) => i.status === "completed" && !st.missing[i.id]) ? ui.openDialog({ kind: "redownload", ids }) : actions.redownload(ids)),
    },
    { label: t("Refresh download address…"), icon: "refresh-url", disabled: !one || done, onSelect: () => one && ui.openDialog({ kind: "refreshUrl", id: one.id }) },
    { label: t("Speed limit…"), icon: "speed-limiter", onSelect: () => ui.openDialog({ kind: "speedLimit", ids }) },
    { separator: true },
    { label: t("Move to folder…"), icon: "folder-open", onSelect: () => void actions.moveToFolder(ids) },
    { label: t("Move to category"), icon: "tag", submenu: categoryEntries },
    { label: t("Move to queue"), icon: "queue", submenu: queueEntries },
    { label: t("Move up in queue"), icon: "chevron-up", disabled: !inQueue, onSelect: () => actions.moveInQueue(ids, -1) },
    { label: t("Move down in queue"), icon: "chevron-down", disabled: !inQueue, onSelect: () => actions.moveInQueue(ids, 1) },
    { separator: true },
    { label: ids.length > 1 ? t("Copy links") : t("Copy link"), icon: "copy", kbd: "Ctrl C", onSelect: () => void actions.copyLinks(ids) },
    { label: t("Details"), icon: "activity", disabled: !one, onSelect: () => one && actions.details(one.id) },
    {
      label: t("Keep in list"),
      icon: "lock-closed",
      checked: list.length > 0 && list.every((i) => i.pinned),
      onSelect: () => void attempt(api.setPinned(ids, !list.every((i) => i.pinned)), t("Could not change the download")),
    },
    { label: propertiesLabel(), icon: "properties", kbd: "F2", disabled: !one, onSelect: () => one && ui.openDialog({ kind: "properties", id: one.id }) },
    { separator: true },
    { label: t("Delete"), icon: "delete", kbd: "Del", danger: true, onSelect: () => actions.requestDelete(ids) },
    { label: t("Delete with files…"), icon: "delete-completed", danger: true, onSelect: () => actions.requestDelete(ids, true) },
  ];
}
