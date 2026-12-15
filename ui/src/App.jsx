import { useColorScheme } from "./hooks/useColorScheme.js";
import { usePopupController } from "./hooks/usePopupController.js";
import { StatusSection } from "./components/StatusSection.jsx";
import { LinkBar } from "./components/LinkBar.jsx";
import { DownloadsSection } from "./components/DownloadsSection.jsx";

export function App() {
  useColorScheme();
  const {
    card,
    downloads,
    linkValue,
    linkError,
    actionError,
    downloadDisabled,
    downloadLabel,
    handleLinkChange,
    handleLinkSubmit,
    schedulePasteProbe,
    handleRetry,
    handlePageInstead,
    handleDownload,
    handleDismiss,
  } = usePopupController();

  return (
    <div className="app">
      <header className="flex flex-none items-center gap-2 px-3.5 pt-3 pb-2">
        <img
          src="icons/icon48.png"
          width="20"
          height="20"
          alt=""
          className="block size-5 shrink-0 rounded-[5px] ring-1 ring-border/70"
        />
        <h1 className="m-0 text-[13.5px] font-semibold leading-[18px] tracking-[-0.02em] text-foreground">
          yt-dlp Downloader
        </h1>
      </header>

      <main className="flex flex-col gap-2.5 px-3 pb-3">
        <StatusSection
          card={card}
          actionError={actionError}
          downloadDisabled={downloadDisabled}
          downloadLabel={downloadLabel}
          onDownload={handleDownload}
          onRetry={handleRetry}
          onPageInstead={handlePageInstead}
        />

        <LinkBar
          value={linkValue}
          error={linkError}
          onChange={handleLinkChange}
          onSubmit={handleLinkSubmit}
          onPasteDetected={schedulePasteProbe}
        />

        <DownloadsSection downloads={downloads} onDismiss={handleDismiss} />
      </main>
    </div>
  );
}
