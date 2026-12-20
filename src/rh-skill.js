/* MiniMax H3 Prompt Skill Loader.
 * Loads packaged skills/h3-multi-skill.md & skills/h3-mv-skill.md via browser.runtime.getURL(...)
 * (with optional local FlowBrowser\skills override on 127.0.0.1:19773), caching in memory and
 * falling back to lightweight built-in rules when running in headless/offline unit tests. */
(root => {
  'use strict';

  const FALLBACK_MULTI = [
    '# H3 Prompt Writing (Full-Reference Ref2VA)',
    'Write all six sections in English in exact order: subject_definitions:, summary:, retention_analysis:, detailed_description:, overall_soundscape:, non_diegetic_music:.',
    'Preserve original dialogue/lyrics verbatim inside <d>[Language] ...</d> and keep <Subject N>, <Picture N>, <Audio N> labels consistent across every section.',
    'Describe concrete composition, subject physics, camera movement, lighting, and sound in playback order matching the exact target duration.'
  ].join('\n');

  const FALLBACK_MV = [
    '# MiniMax H3 Digital Human (MV / Lip-Sync) Rewrite Guide',
    'Output ONLY the six sections in order: subject_definitions:, summary:, retention_analysis:, detailed_description:, overall_soundscape:, non_diegetic_music:.',
    'Bind the main speaker from <Picture 1> as <Subject 1> (S1) speaking or singing continuously from 0.00s right through to the final frame.',
    'ALWAYS end spoken/sung lines with <|cutoff|></d> (or <|cutoff|><|lyrics_end|></d>) and NEVER write lip-closing or silent phrases.'
  ].join('\n');

  const SKILL_FILES = { multi: 'h3-multi-skill', mv: 'h3-mv-skill' };
  const skillCache = new Map();
  const inflight = new Map();

  const S = {
    H3_SKILL: FALLBACK_MULTI,
    H3_REFERENCE_GUIDE: '',
    H3_MV_SKILL: FALLBACK_MV,
    SKILL_FILES,
    builtinSkill(kind) {
      return kind === 'mv'
        ? S.H3_MV_SKILL
        : (S.H3_REFERENCE_GUIDE ? `${S.H3_SKILL}\n${S.H3_REFERENCE_GUIDE}` : S.H3_SKILL);
    },
    async loadSkill(kind = 'multi') {
      const key = kind === 'mv' ? 'mv' : 'multi';
      if (skillCache.has(key)) return skillCache.get(key);
      if (inflight.has(key)) return inflight.get(key);
      const name = SKILL_FILES[key];
      const p = (async () => {
        if (typeof fetch === 'function') {
          try {
            const url = typeof browser !== 'undefined' && browser?.runtime?.getURL
              ? browser.runtime.getURL(`skills/${name}.md`)
              : '';
            if (url) {
              const sig = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined;
              const r = await fetch(url, { cache: 'force-cache', ...(sig ? { signal: sig } : {}) });
              if (r.ok) {
                const txt = String(await r.text()).trim();
                if (txt.length >= 40) {
                  skillCache.set(key, txt);
                  return txt;
                }
              }
            }
          } catch (_) {}
        }
        return S.builtinSkill(key);
      })().finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    }
  };

  root.BAMRhSkill = S;
})(typeof globalThis === 'object' ? globalThis : this);
