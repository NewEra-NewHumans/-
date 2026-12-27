/* 平台图标：全部自研的简洁 SVG（只借版面思路，不复制任何平台的标志素材）。
 * 用法：BAMPlatformIcons.el('flow') 返回 <span class="plat-ico">…</span>；
 *       BAMPlatformIcons.decorate(button, 'flow') 给胶囊/导航按钮加上图标；
 *       BAMPlatformIcons.shortName('vids', 'Google Vids') 给胶囊用的短名。
 * 图标只用基本几何形（圆角方块、播放三角、波浪线、星芒等），颜色为示意色。 */
(root => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const node = (tag, attrs) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    return e;
  };
  const rect = (fill, rx = 5) => node('rect', { x: 3, y: 3, width: 18, height: 18, rx, fill });
  const play = fill => node('path', { d: 'M10 8.4v7.2c0 .8.9 1.3 1.6.9l5.4-3.6c.6-.4.6-1.4 0-1.8L11.6 7.5c-.7-.4-1.6.1-1.6.9z', fill });
  const spark = (fill, cx = 12, cy = 12, r = 6) => node('path', {
    d: `M${cx} ${cy - r}c.7 ${r * .62} ${r * .38} ${r * .93} ${r} ${r}c-${r * .62} .7-${r * .93} ${r * .38}-${r} ${r}c-.7-${r * .62}-${r * .38}-${r * .93}-${r}-${r}c${r * .62}-.7 ${r * .93}-${r * .38} ${r}-${r}z`,
    fill
  });

  const DRAW = {
    // 深色取景框 + 播放三角
    flow: svg => { svg.append(rect('#141a26', 5), play('#fff')); },
    // 紫色方块 + 播放三角 + 小圆点
    vids: svg => {
      svg.append(rect('#7c5cff', 6), play('#fff'),
        node('circle', { cx: 17.6, cy: 6.4, r: 1.7, fill: '#c9bcff' }));
    },
    // 六边形线框 + 中心点（生图）
    chatgpt: svg => {
      svg.append(
        node('path', { d: 'M12 3.4l7.4 4.3v8.6L12 20.6l-7.4-4.3V7.7z', fill: 'none', stroke: '#3f4c5c', 'stroke-width': 1.9, 'stroke-linejoin': 'round' }),
        node('circle', { cx: 12, cy: 12, r: 2.6, fill: '#10a37f' }));
    },
    // 深色方块 + 青色星芒 + 粉点
    dreamina: svg => {
      svg.append(rect('#0b1220', 5), spark('#22d3ee', 11.4, 12.4, 5.4),
        node('circle', { cx: 17.4, cy: 6.6, r: 1.6, fill: '#f472b6' }));
    },
    // 两条蓝色波浪线（无底框）
    muse: svg => {
      for (const [d, c] of [['M3 9.2c2.6-3 5.2-3 7.8 0s5.2 3 7.8 0', '#2563eb'],
                            ['M5.4 15.4c2.2-2.5 4.4-2.5 6.6 0s4.4 2.5 6.6 0', '#38bdf8']]) {
        svg.append(node('path', { d, fill: 'none', stroke: c, 'stroke-width': 2.3, 'stroke-linecap': 'round' }));
      }
    },
    // 深色方块 + 琥珀色字母 R（自排文字，非素材）
    runninghub: svg => {
      const t = node('text', { x: 12, y: 16.6, 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 800, 'font-family': 'system-ui,sans-serif', fill: '#facc15' });
      t.textContent = 'R';
      svg.append(rect('#141414', 5), t);
    },
    // 两个交叠圆环（橙色）
    colab: svg => {
      svg.append(
        node('circle', { cx: 9, cy: 12, r: 5.2, fill: 'none', stroke: '#f59e0b', 'stroke-width': 2.2 }),
        node('circle', { cx: 15, cy: 12, r: 5.2, fill: 'none', stroke: '#ea580c', 'stroke-width': 2.2 }));
    },
    // 青色对话气泡 + 白色星芒
    dola: svg => {
      svg.append(
        node('path', { d: 'M5 4.6h14a1.6 1.6 0 0 1 1.6 1.6v8.2A1.6 1.6 0 0 1 19 16h-8.4L6 20v-4H5a1.6 1.6 0 0 1-1.6-1.6V6.2A1.6 1.6 0 0 1 5 4.6z', fill: '#0ea5a4' }),
        spark('#fff', 12, 10.4, 3.6));
    },
    // 四角星芒（语音与接口）
    gemini: svg => { svg.append(spark('#6366f1', 12, 12, 8), spark('#a5b4fc', 17.6, 6.2, 2.6)); },
    // 白底描边方块 + 两根竖条（暂无界面入口，仅备图标，不出现在导航里）
    elevenlabs: svg => {
      svg.append(
        node('rect', { x: 3.6, y: 3.6, width: 16.8, height: 16.8, rx: 4.6, fill: 'none', stroke: '#2b3442', 'stroke-width': 1.7 }),
        node('rect', { x: 8.6, y: 7.4, width: 2.4, height: 9.2, rx: 1.2, fill: '#2b3442' }),
        node('rect', { x: 13, y: 7.4, width: 2.4, height: 9.2, rx: 1.2, fill: '#2b3442' }));
    },
    // 更多平台：三个圆点
    more: svg => {
      for (const cx of [5.6, 12, 18.4]) svg.append(node('circle', { cx, cy: 12, r: 2, fill: '#94a3b8' }));
    }
  };
  const fallback = svg => {
    for (const [x, y] of [[4, 4], [13.4, 4], [4, 13.4], [13.4, 13.4]]) {
      svg.append(node('rect', { x, y, width: 6.6, height: 6.6, rx: 1.8, fill: '#94a3b8' }));
    }
  };

  const SHORT = { vids: 'Vids', chatgpt: 'ChatGPT', runninghub: 'RunningHub', colab: 'Colab', gemini: 'Gemini', elevenlabs: 'ElevenLabs' };

  function el(id) {
    const span = document.createElement('span');
    span.className = 'plat-ico';
    span.setAttribute('aria-hidden', 'true');
    const svg = node('svg', { viewBox: '0 0 24 24', focusable: 'false' });
    (DRAW[id] || fallback)(svg);
    span.append(svg);
    return span;
  }

  root.BAMPlatformIcons = {
    el,
    has: id => Object.prototype.hasOwnProperty.call(DRAW, id),
    shortName: (id, fallbackName) => SHORT[id] || fallbackName || id,
    // 给已带文字的按钮在最前面加上图标（胶囊 / 左侧导航共用）
    decorate(button, id) {
      if (!button || button.querySelector(':scope > .plat-ico')) return button;
      button.prepend(el(id));
      return button;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
