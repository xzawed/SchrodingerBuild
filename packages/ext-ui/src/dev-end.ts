// Dev build only (the e2e harness): what the end of a session says on the screen, as flags and counts. The texts are not
// logged: dev-log.ts would drop them, and the numbers are what the measurements compare.
import type { WriteOutChoice } from './write-out.js';
import { BUTTONS, type PickId } from './prompt-ids.js';

/** What an end notice (`endNotice`, `leftoverNotice`) says of the last changes. */
export function endNoticeFlags(text: string): { kept: boolean; lost: boolean; unconfirmed: boolean } {
  return {
    kept: text.includes('임시본으로 남겼습니다'),
    lost: text.includes('남기지 못했습니다'),
    unconfirmed: text.includes('마지막 변경이 저장소에 쓰였는지 확인하지 못했습니다'),
  };
}

/** `left` is null where the item names no number. */
export interface BarWriting {
  kind: 'quiet' | 'writing';
  left: number | null;
}

/** The status bar item during a stop (`statusText`). That it is stuck is not in it: the notice `endWritingStuck` says that. */
export class BarWatch {
  private last: BarWriting = { kind: 'quiet', left: null };

  /** What the item says now, or undefined while that is what it said before. */
  look(text: string): BarWriting | undefined {
    const writing = /남은 변경(?:을| (\d+)개를) 저장소에 쓰는 중/.exec(text);
    const now: BarWriting = { kind: writing === null ? 'quiet' : 'writing', left: writing?.[1] === undefined ? null : Number(writing[1]) };
    if (now.kind === this.last.kind && now.left === this.last.left) return undefined;
    this.last = now;
    return now;
  }
}

export function isWriteOutChoice(v: unknown): v is WriteOutChoice {
  return typeof v === 'string' && Object.hasOwn(BUTTONS.endWriting, v);
}

/** The label of the item an answer chooses. The stop's pick is answered like its notice, by the button's id. */
export function pickLabel(id: PickId, answer: string | undefined): string | undefined {
  if (id !== 'endWritingChoice') return answer;
  return isWriteOutChoice(answer) ? BUTTONS.endWriting[answer] : undefined;
}

/**
 * `sh -c` script of `countText`: how many files below `$2` hold `$1`. Of a pipeline `sh` gives only the last status, so a
 * search that failed would have counted as 0 files.
 */
export const COUNT_TEXT_SCRIPT = [
  'found=$(grep -rlF -e "$1" -- "$2")',
  's=$?',
  '[ "$s" -le 1 ] || exit "$s"',
  'if [ -z "$found" ]; then echo 0; else printf "%s\\n" "$found" | wc -l; fi',
].join('\n');
