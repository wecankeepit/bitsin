import { SUMMARY_LEVELS, SUMMARY_LABELS, type SummaryLevel } from "../types";

interface Props {
  currentLevel: SummaryLevel;
  onLevelChange: (level: SummaryLevel) => void;
  onExtrapolate: (direction: "before" | "after") => void;
  loadingLevel: SummaryLevel | null;
  loadingExtrapolation: "before" | "after" | null;
}

export default function LengthControl({
  currentLevel,
  onLevelChange,
  onExtrapolate,
  loadingLevel,
  loadingExtrapolation,
}: Props) {
  return (
    <div className="flex items-center gap-0.5 sm:gap-1 flex-wrap">
      <button
        onClick={() => onExtrapolate("before")}
        disabled={loadingExtrapolation === "before"}
        title="Extrapolate preceding content"
        className="w-7 h-7 sm:w-8 sm:h-8 flex items-center justify-center rounded-md text-xs sm:text-sm font-medium
          bg-(--color-surface-dim) dark:bg-(--color-dark-surface)
          text-(--color-muted) dark:text-(--color-dark-muted)
          hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
          hover:bg-(--color-border) dark:hover:bg-(--color-dark-border)
          disabled:opacity-40 transition-all cursor-pointer disabled:cursor-wait"
      >
        {loadingExtrapolation === "before" ? (
          <span className="animate-spin text-[10px] sm:text-xs">↻</span>
        ) : (
          "←"
        )}
      </button>

      {SUMMARY_LEVELS.map((level) => {
        const isActive = currentLevel === level;
        const isLoading = loadingLevel === level;
        return (
          <button
            key={level}
            onClick={() => onLevelChange(level)}
            disabled={isLoading}
            className={`px-1.5 sm:px-2.5 py-0.5 sm:py-1 rounded-md text-[10px] sm:text-xs font-medium transition-all cursor-pointer disabled:cursor-wait
              ${isActive
                ? "bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper)"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) hover:bg-(--color-border) dark:hover:bg-(--color-dark-border)"
              }`}
          >
            {isLoading ? "..." : SUMMARY_LABELS[level]}
          </button>
        );
      })}

      <button
        onClick={() => onExtrapolate("after")}
        disabled={loadingExtrapolation === "after"}
        title="Extrapolate following content"
        className="w-7 h-7 sm:w-8 sm:h-8 flex items-center justify-center rounded-md text-xs sm:text-sm font-medium
          bg-(--color-surface-dim) dark:bg-(--color-dark-surface)
          text-(--color-muted) dark:text-(--color-dark-muted)
          hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
          hover:bg-(--color-border) dark:hover:bg-(--color-dark-border)
          disabled:opacity-40 transition-all cursor-pointer disabled:cursor-wait"
      >
        {loadingExtrapolation === "after" ? (
          <span className="animate-spin text-[10px] sm:text-xs">↻</span>
        ) : (
          "→"
        )}
      </button>
    </div>
  );
}
