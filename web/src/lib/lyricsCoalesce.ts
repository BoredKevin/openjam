import type { Lyric, LyricPart } from "@braccato/parsers";

/**
 * Coalesces syllable-level LyricParts into whole-word LyricParts so mobile and
 * desktop browsers render smooth word-level karaoke highlighting with fewer DOM nodes.
 */
export function coalesceSyllablesToWords(lyrics: Lyric[]): Lyric[] {
  return lyrics.map((line) => {
    if (!line.parts || line.parts.length <= 1) return line;

    const newParts: LyricPart[] = [];
    let currentWord: LyricPart | null = null;

    for (let i = 0; i < line.parts.length; i++) {
      const part = line.parts[i];
      const partText = part.words || "";

      if (!currentWord) {
        currentWord = {
          ...part,
          words: partText.endsWith("-") ? partText.slice(0, -1) : partText,
        };
      } else {
        const prevText = currentWord.words;
        const prevEndsWithSpace = /\s$/.test(prevText);
        const thisStartsWithSpace = /^\s/.test(partText);
        const prevHadHyphen =
          part.words.startsWith("-") || line.parts[i - 1]?.words?.endsWith("-");
        const backgroundChanged =
          Boolean(currentWord.isBackground) !== Boolean(part.isBackground);
        const explicitChanged =
          Boolean(currentWord.explicit) !== Boolean(part.explicit);

        if (
          backgroundChanged ||
          explicitChanged ||
          ((prevEndsWithSpace || thisStartsWithSpace) && !prevHadHyphen)
        ) {
          newParts.push(currentWord);
          currentWord = {
            ...part,
            words: partText.endsWith("-") ? partText.slice(0, -1) : partText,
          };
        } else {
          let appendText = partText;
          if (appendText.endsWith("-") && i < line.parts.length - 1) {
            appendText = appendText.slice(0, -1);
          }
          currentWord.words += appendText;
          const endMs = part.startTimeMs + part.durationMs;
          currentWord.durationMs = Math.max(
            currentWord.durationMs,
            endMs - currentWord.startTimeMs
          );
        }
      }
    }

    if (currentWord) {
      newParts.push(currentWord);
    }

    return {
      ...line,
      parts: newParts,
    };
  });
}
