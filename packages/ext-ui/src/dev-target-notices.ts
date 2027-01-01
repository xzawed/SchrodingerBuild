// Texts of the stops of an editing start with dev.target (M13 design 5.9). Fixed words and fixed names only: no
// target name, path, Dockerfile line, build output or parser key path ever reaches them (A1).

import { BUILTIN_DEV_IMAGES, type ProjectConfigField } from '@sbuild/ext-protocol';
import { BUTTONS } from './prompt-ids.js';
import { probeCodeText, unsupportedText, type ProbeCode } from './target-image.js';

export const DEV_TARGET_STOP_IDS = [
  'devTargetConfigInvalid',
  'devTargetNeedsLanguage',
  'devTargetDockerfileUnreadable',
  'devTargetBuildFailed',
  'devTargetOverlayFailed',
  'devTargetUnsupported',
  'devTargetHiddenContent',
  'devTargetRejected',
  'devTargetMountClash',
] as const;
export type DevTargetStop = (typeof DEV_TARGET_STOP_IDS)[number];

export type StopTextId = DevTargetStop | 'projectConfigUnreadable' | 'projectConfigInvalid';

/** Ends every target stop: the files are ciphertext, so the editor window is the only place to fix them (5.2). */
const OPEN_TO_FIX = 'Dockerfile이나 schrodinger.yml을 고치려면 이 단추로 여세요.';

/** The only key positions a text may name: an index into the chosen target's own lists, never the target's name. */
const KEY_AT = /^build\.(?:caches|writable)\[\d{1,2}\]$/;

export function devTargetStopText(
  id: StopTextId,
  p: { at?: string; codes?: readonly ProbeCode[]; proxy?: boolean; unverified?: boolean; field?: ProjectConfigField } = {},
): string {
  switch (id) {
    case 'projectConfigUnreadable':
    case 'projectConfigInvalid': {
      const field = id === 'projectConfigInvalid' && p.field !== undefined ? `(${p.field})` : '';
      return `schrodinger.yml을 읽지 못해${field} 편집을 시작하지 않습니다. 이 파일을 고치려면 "${BUTTONS[id].open}"로 여세요.`;
    }
    default:
      return `${targetText(id, p)} ${OPEN_TO_FIX}`;
  }
}

function targetText(id: DevTargetStop, p: { at?: string; codes?: readonly ProbeCode[]; proxy?: boolean; unverified?: boolean }): string {
  const place = p.at !== undefined && KEY_AT.test(p.at) ? `대상의 ${p.at} 경로` : '대상의 한 경로';
  switch (id) {
    case 'devTargetConfigInvalid':
      return 'schrodinger.yml의 dev.target 설정이 올바르지 않아 대상 환경으로 시작하지 않습니다. 터미널에서 sbuild build로 targets를 확인할 수 있습니다.';
    case 'devTargetNeedsLanguage':
      return `dev.target을 쓰려면 schrodinger.yml의 devImage에 언어(${BUILTIN_DEV_IMAGES.join(', ')})를 적어야 합니다.`;
    case 'devTargetDockerfileUnreadable':
      return '대상의 빌드 Dockerfile을 읽지 못해 대상 환경으로 시작하지 않습니다.';
    case 'devTargetBuildFailed':
      // Docker could not confirm the image it has: no build failed, so sbuild build would show nothing.
      if (p.unverified === true) return 'Docker에서 대상 환경 이미지를 확인하지 못해 대상 환경으로 시작하지 않습니다.';
      return (
        '대상 환경 이미지를 만들지 못했습니다. 터미널에서 sbuild build를 실행하면 같은 Dockerfile의 빌드 출력을 볼 수 있습니다.' +
        (p.proxy === true
          ? ' sbuild build는 sbuild.containerProxy를 쓰지 않아, 프록시가 있어야 받을 수 있는 네트워크에서는 다른 까닭으로 실패할 수 있습니다.'
          : '')
      );
    case 'devTargetOverlayFailed':
      return p.unverified === true
        ? 'Docker에서 대상 환경 위에 얹은 개발 컨테이너 층을 확인하지 못해 대상 환경으로 시작하지 않습니다.'
        : '대상 환경 위에 개발 컨테이너 층을 얹지 못했습니다.';
    case 'devTargetUnsupported': {
      // The probe did not run to its end, so nothing is known about the image.
      if (p.unverified === true) return 'Docker에서 대상 환경 이미지로 편집기 컨테이너를 띄울 수 있는지 확인하지 못해 대상 환경으로 시작하지 않습니다.';
      // Fixed descriptions only; a code without one (hidden, link, anything else) is left out rather than shown.
      const codes = (p.codes ?? []).filter((c) => {
        try {
          probeCodeText(c);
          return true;
        } catch {
          return false;
        }
      });
      return codes.length === 0
        ? '대상 환경 이미지로는 편집기 컨테이너를 띄울 수 없습니다.'
        : `대상 환경 이미지로는 편집기 컨테이너를 띄울 수 없습니다: ${unsupportedText(codes)}`;
    }
    case 'devTargetHiddenContent':
      return `${place}에 이미지 내용이 있습니다. 편집기에서는 그 경로가 메모리로 덮여 내용이 가려지므로 대상 환경으로 시작하지 않습니다.`;
    case 'devTargetRejected':
      return (
        '대상 환경 이미지가 볼륨(VOLUME), ONBUILD, SBUILD_ 환경 변수나 로더 변수(비어 있지 않은 LD_PRELOAD·LD_AUDIT·GCONV_PATH, ' +
        '편집기 컨테이너에서 쓸 수 있는 곳을 가리키는 LD_LIBRARY_PATH)를 선언해 편집기 컨테이너로 쓸 수 없습니다.'
      );
    case 'devTargetMountClash':
      return `${place}가 편집기 컨테이너나 시스템 폴더와 겹치거나 이미지 안의 링크를 지나 대상 환경으로 시작하지 않습니다.`;
  }
}
