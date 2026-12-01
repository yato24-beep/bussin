import { tr } from './i18n.js';

/**
 * Shared speed & position-age formatting for the bus detail card.
 * Enforces strict freshness honesty:
 * - "LIVE SPEED" shows live speed ONLY when fix age < 60s.
 * - Otherwise renders muted "Last known <speed> km/h - <age>" (or "Speed unavailable - <age>").
 * - Uses ONE unified "Position updated <age>" line so no duplicate "Last seen / updated" lines appear.
 */
export function formatFixAgeText(fixAgeSec, lang = 'en') {
  const sec = Math.max(0, Math.round(Number(fixAgeSec) || 0));
  if (sec < 60) {
    return tr(lang, 'secAgoLong', { s: sec });
  }
  const mins = Math.max(1, Math.round(sec / 60));
  return tr(lang, 'minAgoLong', { m: mins });
}

export function formatPositionUpdatedText(fixAgeSec, lang = 'en') {
  return tr(lang, 'positionUpdated', { age: formatFixAgeText(fixAgeSec, lang) });
}

export function computeCardSpeedDisplay({
  fixAgeSec,
  realSpeedKmH = null,
  isStopped = false,
  speedState = 'stopped',
  isEstimatedSpeed = false,
  stopStateLabel = '',
  lang = 'en',
}) {
  const sec = Math.max(0, Math.round(Number(fixAgeSec) || 0));
  const ageText = formatFixAgeText(sec, lang);
  const updatedText = tr(lang, 'positionUpdated', { age: ageText });
  const hasKnownSpeed = Number.isFinite(realSpeedKmH) && realSpeedKmH !== null;
  const roundedSpeed = hasKnownSpeed ? Math.max(0, Math.round(realSpeedKmH)) : null;

  if (sec < 60) {
    if (!hasKnownSpeed) {
      return {
        isLive: true,
        muted: false,
        color: 'var(--text-primary)',
        mainText: tr(lang, 'speedUnavailable'),
        subText: '',
        mainFontSize: '12px',
        updatedText,
        speedKey: `live:unavail:${lang}`,
      };
    }
    if (isStopped) {
      const stopTxt = stopStateLabel || tr(lang, 'stoppedZero');
      return {
        isLive: true,
        muted: false,
        color: 'var(--text-primary)',
        mainText: stopTxt,
        subText: '',
        mainFontSize: '12px',
        updatedText,
        speedKey: `live:stopped:${stopTxt}:${lang}`,
      };
    }
    const stateMap = {
      'in transit': tr(lang, 'speedInTransit'),
      slow: tr(lang, 'speedSlow'),
      stopped: tr(lang, 'speedStopped'),
    };
    const subText = isEstimatedSpeed ? tr(lang, 'speedEst') : ` ${stateMap[speedState] || speedState}`;
    return {
      isLive: true,
      muted: false,
      color: roundedSpeed >= 10 ? 'var(--speed-healthy)' : 'var(--text-primary)',
      mainText: `${roundedSpeed} km/h`,
      subText,
      mainFontSize: '',
      updatedText,
      speedKey: `live:move:${roundedSpeed}:${subText}:${lang}`,
    };
  }

  // Fix age >= 60s: never present old speed as LIVE SPEED
  const mainText = hasKnownSpeed
    ? tr(lang, 'lastKnownSpeedAge', { speed: roundedSpeed, age: ageText })
    : tr(lang, 'speedUnavailableAge', { age: ageText });
  return {
    isLive: false,
    muted: true,
    color: 'var(--text-muted)',
    mainText,
    subText: '',
    mainFontSize: '12px',
    updatedText,
    speedKey: `stale:${hasKnownSpeed ? roundedSpeed : 'unavail'}:${ageText}:${lang}`,
  };
}
