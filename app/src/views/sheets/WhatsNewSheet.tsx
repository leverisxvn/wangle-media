import { useEffect } from "react";
import { BrandTile } from "../../components/LogoMark";
import { Icon, type IconName } from "../../design/icons";
import { patchSettings } from "../../lib/actions";
import { t, tk } from "../../lib/i18n";
import { openTools } from "../../lib/tools";
import { useApp } from "../../lib/store";
import { useUi } from "../../lib/ui";
import { versionNewer } from "../../lib/version";

type Change = { since: string; icon: IconName; title: string; body: string; credit?: string; action?: "sounds" | "language" | "appearance" | "tools" | "statistics" | "automation" };

/**
 * What this version brings (shown once after an update, and from About Wangle.AI Media), then what the
 * version before brought, for people updating from older ones. Titles and bodies are translated
 * where they're shown; `since` is the version that brought it; `credit` is the contributor's handle.
 */
const CHANGES: Change[] = [
  {
    since: "1.3.3",
    icon: "music",
    title: tk("Audio in more formats"),
    body: tk("Audio only in the video window saves MP3, M4A, Opus or FLAC."),
  },
  {
    since: "1.3.3",
    icon: "torrent",
    title: tk("Faster torrents"),
    body: tk("Peers can now connect to Wangle.AI Media too, and a torrent that stands still starts again by itself."),
    credit: "MrBlizo",
  },
  {
    since: "1.3.3",
    icon: "sidebar",
    title: tk("Sidebar sections"),
    body: tk("Queues, Tools and Grabber can be hidden from the sidebar."),
    credit: "Abosmra",
    action: "appearance",
  },
  {
    since: "1.3.3",
    icon: "monitor",
    title: tk("System title bar"),
    body: tk("Wangle.AI Media's windows can have the system's own title bar and frame."),
    credit: "limburatorul",
    action: "appearance",
  },
  {
    since: "1.3.3",
    icon: "lock",
    title: tk("Browser sign-in"),
    body: tk("Choose the sites whose browser sign-in Wangle.AI Media may use for downloads."),
    credit: "limburatorul",
  },
  {
    since: "1.3.3",
    icon: "globe",
    title: tk("Persian"),
    body: tk("Wangle.AI Media speaks Persian."),
    credit: "EbiDevSharp",
    action: "language",
  },
  // 1.3.2
  {
    since: "1.3.2",
    icon: "columns",
    title: tk("Arrange the columns"),
    body: tk("Drag a column header to put the column where you want it."),
    credit: "JlassiRafet",
  },
  {
    since: "1.3.2",
    icon: "sidebar",
    title: tk("Narrow sidebar"),
    body: tk("The button next to the Wangle.AI Media logo narrows the sidebar to its icons."),
    credit: "JlassiRafet",
  },
  {
    since: "1.3.2",
    icon: "tag",
    title: tk("Move to category"),
    body: tk("Right-click downloads to move them to another category."),
    credit: "limburatorul",
  },
  {
    since: "1.3.2",
    icon: "subtitle",
    title: tk("Auto-generated subtitles"),
    body: tk("When a video has no subtitles in your languages, Wangle.AI Media can save the ones the site made automatically."),
  },
  {
    since: "1.3.2",
    icon: "globe",
    title: tk("Greek"),
    body: tk("Wangle.AI Media speaks Greek."),
    credit: "Camthalion77",
    action: "language",
  },
];

/** An update from `seen` brings something listed here (a release of fixes alone opens nothing). */
export function bringsNews(seen: string): boolean {
  return CHANGES.some((c) => versionNewer(c.since, seen));
}

export function WhatsNewSheet() {
  const version = useApp((s) => s.version);
  return (
    <div className="whatsnew">
      <header className="whatsnew__head">
        <BrandTile size={52} />
        <div>
          <h2>{t("Wangle.AI Media {version} is here", { version })}</h2>
          <p className="text-secondary">{t("Batch downloads and video editing in one desktop workspace.")}</p>
        </div>
      </header>

      <ChangeList changes={CHANGES} />
    </div>
  );
}

function ChangeList({ changes }: { changes: Change[] }) {
  const openSheet = useUi((s) => s.openSheet);
  return (
    <ul className="whatsnew__list">
      {changes.map((c) => (
        <li key={c.title}>
          <span className="whatsnew__icon">
            <Icon name={c.icon} size={16} />
          </span>
          <div>
            <b>{t(c.title)}</b>
            <div className="t-small text-secondary">
              {t(c.body)}
              {c.credit && ` ${t("Thanks to {name}!", { name: c.credit })}`}{" "}
              {c.action === "sounds" && (
                <button type="button" className="linkbtn" onClick={() => openSheet({ kind: "settings", section: "sounds" })}>
                  {t("Try them")}
                </button>
              )}
              {c.action === "appearance" && (
                <button type="button" className="linkbtn" onClick={() => openSheet({ kind: "settings", section: "appearance" })}>
                  {t("Try it")}
                </button>
              )}
              {c.action === "automation" && (
                <button type="button" className="linkbtn" onClick={() => openSheet({ kind: "settings", section: "automation" })}>
                  {t("Set it up")}
                </button>
              )}
              {c.action === "statistics" && (
                <button type="button" className="linkbtn" onClick={() => openSheet({ kind: "settings", section: "statistics" })}>
                  {t("Take a look")}
                </button>
              )}
              {c.action === "tools" && (
                <button type="button" className="linkbtn" onClick={() => openTools({ tab: "convert", paths: [] })}>
                  {t("Try it")}
                </button>
              )}
              {c.action === "language" && (
                <button type="button" className="linkbtn" onClick={() => openSheet({ kind: "settings", section: "general" })}>
                  {t("Choose a language")}
                </button>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * Opens "What's new" once after Wangle.AI Media was updated, when the main window is on screen (not while
 * it starts hidden in the tray). A fresh install shows the onboarding instead and only records
 * the version.
 */
export function useWhatsNew() {
  const version = useApp((s) => s.version);
  const seen = useApp((s) => s.settings?.lastSeenVersion);
  const onboarded = useApp((s) => s.settings?.onboardingDone);
  useEffect(() => {
    if (!version || seen === undefined || onboarded === undefined || seen === version) return;
    if (!onboarded || (seen && (!versionNewer(version, seen) || !bringsNews(seen)))) {
      void patchSettings({ lastSeenVersion: version });
      return;
    }
    const show = () => {
      if (document.visibilityState !== "visible") return false;
      if (!useUi.getState().sheet) useUi.getState().openSheet({ kind: "whatsnew" });
      void patchSettings({ lastSeenVersion: version });
      return true;
    };
    if (show()) return;
    const onVisible = () => {
      if (show()) document.removeEventListener("visibilitychange", onVisible);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [version, seen, onboarded]);
}
