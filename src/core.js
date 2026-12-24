/* Boardview core: parsers for Altium outputs + BRD/BVR writers. Units inside: mils, Y up. */
var BV = (function () {
  'use strict';
  var MM = 1 / 0.0254; // mm -> mil

  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : NaN; }
  function toMil(v, defUnit) {
    if (v == null) return NaN;
    var s = String(v).trim().toLowerCase();
    var n = parseFloat(s);
    if (!isFinite(n)) return NaN;
    if (/mm$/.test(s)) return n * MM;
    if (/mil$/.test(s)) return n;
    if (/in$|inch$/.test(s)) return n * 1000;
    return defUnit === 'mm' ? n * MM : n;
  }
  function cleanNet(n) {
    n = (n || '').trim();
    if (!n || /^n\/?c$/i.test(n) || /^no[_ ]?net$/i.test(n)) return 'UNCONNECTED';
    return n.replace(/\s+/g, '_');
  }
  function cleanRef(r) { return (r || '').trim().replace(/\s+/g, '_'); }

  /* ---------- detection ---------- */
  function detect(name, text) {
    var head = text.slice(0, 20000);
    if (/^\s*\{/.test(head) && /"altium-boardview/.test(head)) return 'json';
    if (/BVRAW_FORMAT_3/.test(head)) return 'bvr';
    if (/^\s*str_length:/m.test(head) && /^\s*var_data:/m.test(head)) return 'brd';
    if (/\|RECORD=/i.test(head)) return 'ascii';
    if (/^P\s+(JOB|UNITS|CODE)/m.test(head) || /^3[1-6]7\S/m.test(head)) return 'ipc356';
    if (/%FS[LT]?[AI]?X\d\dY\d\d\*%/.test(head) || /^G04 /m.test(head)) return 'gerber';
    if (/designator/i.test(head)) {
      var hl = (head.split(/\r?\n/).filter(function (l) { return /designator/i.test(l); })[0] || '').toLowerCase();
      if (/center|mid[\s-]?x|ref[\s-]?x|pos[\s-]?x|"x"|,x,|\bx\(/.test(hl)) return 'pnp';
      if (/comment|value|quantity|qty/.test(hl)) return 'bom';
      return 'pnp';
    }
    return null;
  }

  /* ---------- Altium PCB ASCII ---------- */
  function parseRecordLine(line) {
    var o = {};
    var parts = line.split('|');
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i], k = p.indexOf('=');
      if (k > 0) o[p.slice(0, k).toUpperCase()] = p.slice(k + 1);
    }
    if (line.includes('UNICODE__')) {
      var reader = typeof PCBDOC !== 'undefined' ? PCBDOC : require('./pcbdoc.js');
      return reader.unicodeProps(o);
    }
    return o;
  }
  function parseAscii(text) {
    var regions = [], nets = [], comps = [], pads = [], texts = [], board = null, edgeArcs = [], edgeSegs = [];
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (L.indexOf('RECORD=') < 0) continue;
      var r = parseRecordLine(L), t = (r.RECORD || '').toLowerCase();
      if (t === 'net') nets.push(r.NAME || '');
      else if (t === 'component') comps.push(r);
      else if (t === 'pad') pads.push(r);
      else if (t === 'board' && !board && 'VX0' in r) board = r;
      else if (t === 'region' && /^(true|1)$/i.test(r.ISBOARDCUTOUT) && +(r.KIND || 0) === 0) regions.push(asciiOutline(r));
      else if (t === 'text' && (/^(true|1)$/i.test(r.COMMENT) || /^(true|1)$/i.test(r.DESIGNATOR)) && r.COMPONENT != null) texts.push(r);
      else if ((t === 'arc' || t === 'track') && /^(MECHANICAL\d+|KEEPOUT)$/i.test(r.LAYER || '') && r.COMPONENT == null) {
        if (t === 'arc') edgeArcs.push([r.LAYER.toUpperCase(), toMil(r['LOCATION.X'], 'mil'), toMil(r['LOCATION.Y'], 'mil'), toMil(r.RADIUS, 'mil'), num(r.STARTANGLE), num(r.ENDANGLE)]);
        else edgeSegs.push([r.LAYER.toUpperCase(), toMil(r.X1, 'mil'), toMil(r.Y1, 'mil'), toMil(r.X2, 'mil'), toMil(r.Y2, 'mil')]);
      }
    }
    texts.forEach(function (tr) {
      var ci = parseInt(tr.COMPONENT, 10), v = (tr.TEXT || '').trim();
      if (ci >= 0 && ci < comps.length && v && v.charAt(0) !== '=') {
        if (/^(true|1)$/i.test(tr.DESIGNATOR)) comps[ci]._label = v;
        else comps[ci]._value = v;
      }
    });
    var parts = {}, order = [];
    var reader = typeof PCBDOC !== 'undefined' ? PCBDOC : require('./pcbdoc.js');
    for (var c = 0; c < comps.length; c++) {
      var cr = comps[c];
      var ref = cleanRef(reader.placedRef(cr, cr._label) || cr.NAME || '');
      var bottom = /bottom/i.test(cr.LAYER || '');
      comps[c]._ref = ref; comps[c]._bottom = bottom;
    }
    var holes = [];
    for (var j = 0; j < pads.length; j++) {
      var pr = pads[j];
      var ci = parseInt(pr.COMPONENT, 10), hole = toMil(pr.HOLESIZE, 'mil');
      if (!(ci >= 0 && ci < comps.length)) { if (hole > 0) holes.push([toMil(pr.X, 'mil'), toMil(pr.Y, 'mil'), hole]); continue; } // free pads: only mounting holes matter
      var comp = comps[ci], key = ci; // one part per placed component, as in the binary reader
      if (!parts[key]) {
        parts[key] = { ref: '', bottom: comp._bottom, smd: true, pins: [], rot: num(comp.ROTATION) || 0,
                       value: comp._value || '', footprint: comp.PATTERN || '', desc: comp.SOURCEDESCRIPTION || comp.DESCRIPTION || '' };
        order.push(key);
      }
      var ni = parseInt(pr.NET, 10);
      var net = (ni >= 0 && ni < nets.length) ? nets[ni] : '';
      if (hole > 0) parts[key].smd = false;
      // the real copper: size, angle and shape of the pad on its own layer
      var bot = /bottom/i.test(pr.LAYER || ''), pre = bot ? 'BOT' : 'TOP';
      var sx = toMil(pr[pre + 'XSIZE'] || pr.XSIZE, 'mil'), sy = toMil(pr[pre + 'YSIZE'] || pr.YSIZE, 'mil');
      var shp = String(pr[(bot ? 'BOTLAYER' : 'TOPLAYER') + 'SHAPE'] || pr[pre + 'SHAPE'] || pr.SHAPE || '').toUpperCase();
      var crp = num(pr[(bot ? 'BOTLAYER' : 'TOPLAYER') + 'CRPCT']), sh;
      if (/ROUNDEDRECT/.test(shp)) sh = 'rr'; else if (/RECT/.test(shp)) sh = 'r'; else if (/OCT/.test(shp)) sh = 'oct';
      else if (/ROUND|CIRC/.test(shp)) sh = Math.abs(sx - sy) < 0.01 ? 'c' : 'o'; else sh = null;
      var pin = { x: toMil(pr.X, 'mil'), y: toMil(pr.Y, 'mil'), net: cleanNet(net), name: (pr.NAME || '').trim(),
                  r: (isFinite(sx) && isFinite(sy)) ? Math.min(sx, sy) / 2 : NaN, hole: hole > 0 ? hole : 0 };
      if (sh && sx > 0 && sy > 0) { pin.w = sx; pin.h = sy; pin.rot = num(pr.ROTATION) || 0; pin.sh = sh; pin.cr = isFinite(crp) ? crp / 100 : 0.5; }
      else if (hole > 0) { pin.w = pin.h = hole; pin.rot = 0; pin.sh = 'c'; pin.r = hole / 2; pin.npth = true; } // a bare hole without copper
      parts[key].pins.push(pin);
    }
    // names, as in the binary reader: no designator -> "no designator"; a repeated one stays on the copy wired from the schematic
    var byName = {}, used = {};
    function uniq(b) { var r = b; while (used[r]) r += '\u200b'; used[r] = 1; return r; }
    function wired(p) { return p.pins.filter(function (q) { return q.net && q.net !== 'UNCONNECTED'; }).length; }
    order.forEach(function (ci) {
      var p = parts[ci], c = comps[ci], nm = c._ref;
      p.free = !c.SOURCEUNIQUEID && !wired(p);
      if (/^comment$/i.test(p.value)) p.value = '';
      if (!nm) { p.ref = uniq('no designator'); return; }
      (byName[nm] = byName[nm] || []).push(p);
    });
    Object.keys(byName).forEach(function (nm) {
      byName[nm].slice().sort(function (a, b) { return (a.free - b.free) || (wired(b) - wired(a)); })
        .forEach(function (p, i) { p.ref = i ? uniq((nm.replace(/\d.*$/, '') || nm) + '?') : uniq(nm); });
    });
    var outline = board ? asciiOutline(board) : null;
    var plist = order.map(function (k) { return parts[k]; });
    var paths = regions.filter(Boolean);
    return { parts: plist, outline: outline, holes: holes, cutPaths: paths, cutouts: findCutouts(outline, edgeArcs, edgeSegs, plist, holes, paths),
             info: comps.length + ' компонентов, ' + pads.length + ' падов, ' + nets.length + ' цепей' };
  }
  /* holes cut out of the board that the board shape itself does not carry: whole circles drawn on the layer that holds
     the board edge (the mechanical layer whose lines run along the outline), lying fully inside the board and not
     centred on a component (lens / body circles on the same layer). arcs: [layer, cx, cy, r, sa, ea]; segs: [layer, x1, y1, x2, y2] */
  function inOutline(outline, x, y) { var c = false; for (var i = 0, j = outline.length - 1; i < outline.length; j = i++) { var a = outline[i], b = outline[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
  function findCutouts(outline, arcs, segs, parts, holes, paths) {
    if (!outline || outline.length < 4 || (!arcs.length && !segs.length)) return [];
    function dEdge(x, y) {
      var m = Infinity;
      for (var i = 0; i + 1 < outline.length; i++) {
        var a = outline[i], b = outline[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy, t = l ? ((x - a[0]) * dx + (y - a[1]) * dy) / l : 0;
        t = Math.max(0, Math.min(1, t)); m = Math.min(m, Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy));
      }
      return m;
    }

    var score = {};
    arcs.forEach(function (a) { [a[4], a[5]].forEach(function (ang) { var t = ang * Math.PI / 180; if (dEdge(a[1] + a[3] * Math.cos(t), a[2] + a[3] * Math.sin(t)) < 3) score[a[0]] = (score[a[0]] || 0) + 1; }); });
    segs.forEach(function (s) { if (dEdge(s[1], s[2]) < 3 && dEdge(s[3], s[4]) < 3) score[s[0]] = (score[s[0]] || 0) + 2; });
    var layer = null, best = 3; Object.keys(score).forEach(function (l) { if (score[l] > best) { best = score[l]; layer = l; } });
    if (layer == null) return [];
    // Infer closed interior routes only on the layer matching the perimeter.
    // Explicit board regions take precedence over their mechanical copies.
    if (paths.length) return [];
    var routes = segs.filter(function (s) { return String(s[0]) === layer; })
      .map(function (s) { return [[s[1], s[2]], [s[3], s[4]]]; });
    arcs.forEach(function (a) {
      if (String(a[0]) !== layer || !(a[3] > 0)) return;
      var sweep = ((a[5] - a[4]) % 360 + 360) % 360;
      if (!(sweep >= 0.01 && sweep <= 359.99)) return;
      var pts = [], n = Math.ceil(sweep / 2);
      for (var i = 0; i <= n; i++) {
        var angle = (a[4] + sweep * i / n) * Math.PI / 180;
        pts.push([a[1] + a[3] * Math.cos(angle), a[2] + a[3] * Math.sin(angle)]);
      }
      routes.push(pts);
    });
    chain(routes).forEach(function (line) {
      var a = line[0], b = line[line.length - 1];
      if (line.length < 4 || Math.hypot(a[0] - b[0], a[1] - b[1]) >= 1) return;
      if (!line.every(function (q) { return inOutline(outline, q[0], q[1]) && dEdge(q[0], q[1]) > 1; })) return;
      line[line.length - 1] = a;
      paths.push(line);
    });
    // circles around a component (lens, holder, body marks) are not holes: anything within 7.5 mm of a component's pins is left alone
    var boxes = parts.map(function (p) { var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; p.pins.forEach(function (q) { x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); }); return [x0 - 300, y0 - 300, x1 + 300, y1 + 300]; });
    var drilled = (holes || []).concat([].concat.apply([], parts.map(function (p) { return p.pins.filter(function (q) { return q.hole > 0; }).map(function (q) { return [q.x, q.y, q.hole]; }); })));
    return arcs.filter(function (a) {
      var sw = ((a[5] - a[4]) % 360 + 360) % 360;
      if (String(a[0]) !== String(layer) || !(sw < 0.01 || sw > 359.99) || a[3] < 39) return false; // whole circles of 1 mm and more
      if (!inOutline(outline, a[1], a[2]) || dEdge(a[1], a[2]) < a[3] + 2) return false;
      if (drilled.some(function (h) { return Math.hypot(h[0] - a[1], h[1] - a[2]) < a[3]; })) return false; // just the drawing of a hole that is already drilled
      return !boxes.some(function (b) { return a[1] >= b[0] && a[1] <= b[2] && a[2] >= b[1] && a[2] <= b[3]; });
    }).map(function (a) { return [a[1], a[2], a[3]]; });
  }
  function asciiOutline(b) {
    var v = [];
    for (var i = 0; ('VX' + i) in b; i++) {
      v.push({ x: toMil(b['VX' + i], 'mil'), y: toMil(b['VY' + i], 'mil'), kind: b['KIND' + i] || '0',
               cx: toMil(b['CX' + i], 'mil'), cy: toMil(b['CY' + i], 'mil'), r: toMil(b['R' + i], 'mil'),
               sa: num(b['SA' + i]), ea: num(b['EA' + i]) });
    }
    return vertexLoop(v);
  }
  function vertexLoop(v) {
    if (!v.length) return null;
    // as in KiCad's importer: a round vertex is an arc from SA to EA (counter-clockwise) around (CX, CY),
    // walked from whichever end lies at the vertex point; a point every 1.5° keeps round boards round
    var pts = [];
    for (var k = 0; k < v.length; k++) {
      var a = v[k];
      if (a.kind !== '0' && a.kind !== '' && isFinite(a.r) && a.r > 0 && isFinite(a.sa) && isFinite(a.ea)) {
        var sa = a.sa * Math.PI / 180, sw = ((a.ea - a.sa) % 360 + 360) % 360; if (sw < 1e-6) sw = 360; sw *= Math.PI / 180;
        var p0 = [a.cx + a.r * Math.cos(sa), a.cy + a.r * Math.sin(sa)], p1 = [a.cx + a.r * Math.cos(sa + sw), a.cy + a.r * Math.sin(sa + sw)];
        var fwd = Math.hypot(p0[0] - a.x, p0[1] - a.y) <= Math.hypot(p1[0] - a.x, p1[1] - a.y), ns = Math.max(2, Math.ceil(sw / (1.5 * Math.PI / 180)));
        for (var s = 0; s <= ns; s++) { var t = fwd ? s / ns : 1 - s / ns, ang = sa + sw * t; pts.push([a.cx + a.r * Math.cos(ang), a.cy + a.r * Math.sin(ang)]); }
      } else pts.push([a.x, a.y]);
    }
    pts = pts.filter(function (q, i) { return !i || Math.hypot(q[0] - pts[i-1][0], q[1] - pts[i-1][1]) > 1e-6; });
    if (pts.length < 3 || pts.some(function (q) { return !isFinite(q[0]) || !isFinite(q[1]); })) return null;
    if (Math.hypot(pts[0][0] - pts[pts.length-1][0], pts[0][1] - pts[pts.length-1][1]) > 1e-6) pts.push(pts[0]);
    return pts;
  }

  /* ---------- IPC-D-356A ---------- */
  function parseIpc356(text) {
    var lines = text.split(/\r?\n/);
    var scale = 0.1; // CUST 0 / 2: 0.0001 inch -> mil
    var alias = {};
    var parts = {}, order = [], edge = [], inEdge = false, nPins = 0;
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (/^P\s/.test(L)) {
        var u = L.match(/UNITS\s+(CUST\s*(\d)|SI|ENGLISH)/i);
        if (u) {
          if (/SI/i.test(u[1]) || u[2] === '1') scale = 0.001 * MM; else scale = 0.1;
        }
        var nn = L.match(/^P\s+(NNAME\d+)\s+(\S+)/);
        if (nn) alias[nn[1]] = nn[2];
        continue;
      }
      var code = L.slice(0, 3);
      if (code === '389') { inEdge = true; edgeXY(L.slice(3), edge, scale); continue; }
      if (code === '089' && inEdge) { edgeXY(L.slice(3), edge, scale); continue; }
      if (code !== '089') inEdge = false;
      if (!/^3[12]7$/.test(code)) continue;
      var net = L.slice(3, 17).trim();
      if (alias[net]) net = alias[net];
      var body = L.slice(17);
      var rp = body.match(/^\s*(\S+?)\s*-\s*(\S*?)(?=\s|D\d|M|$)/) || body.match(/^\s*(\S+)/);
      if (!rp) continue;
      var ref = cleanRef(rp[1]), pin = (rp[2] || '').trim();
      if (!ref || /^via$/i.test(ref)) continue;
      var rest = body.slice(rp[0].length);
      var acc = rest.match(/A(0\d)/);
      var after = acc ? rest.slice(acc.index + 3) : rest;
      var re = /X\s*([+-]?\d+)\s*Y\s*([+-]?\d+)/g, xy = re.exec(after), sz = re.exec(after);
      if (!xy) continue;
      var side = acc ? acc[1] : '00';
      var hole = /D\d+P/.test(acc ? rest.slice(0, acc.index) : rest) || code === '317';
      if (!parts[ref]) { parts[ref] = { ref: ref, bottom: null, smd: !hole, pins: [], sides: {} }; order.push(ref); }
      var P = parts[ref];
      if (hole) P.smd = false;
      P.sides[side] = (P.sides[side] || 0) + 1;
      P.pins.push({ x: parseInt(xy[1], 10) * scale, y: parseInt(xy[2], 10) * scale, net: cleanNet(net), name: pin,
                    r: sz ? Math.min(+sz[1], +sz[2]) * scale / 2 : NaN });
      nPins++;
    }
    var list = order.map(function (k) {
      var p = parts[k], s = p.sides;
      p.bottom = (s['02'] || 0) > (s['01'] || 0);
      delete p.sides; return p;
    });
    return { parts: list, outline: edge.length > 2 ? closeLoop(edge) : null,
             info: list.length + ' компонентов, ' + nPins + ' пинов' };
  }
  function edgeXY(s, out, scale) {
    var re = /X\s*([+-]?\d+)\s*Y\s*([+-]?\d+)/g, m;
    while ((m = re.exec(s))) out.push([parseInt(m[1], 10) * scale, parseInt(m[2], 10) * scale]);
  }
  function closeLoop(p) {
    var a = p[0], b = p[p.length - 1];
    if (Math.abs(a[0] - b[0]) > 0.5 || Math.abs(a[1] - b[1]) > 0.5) p = p.concat([a]);
    return p;
  }

  /* ---------- Pick & Place ---------- */
  function splitRow(line, sep) {
    if (sep === ',') {
      var out = [], cur = '', q = false;
      for (var i = 0; i < line.length; i++) {
        var c = line[i];
        if (c === '"') q = !q; else if (c === ',' && !q) { out.push(cur); cur = ''; } else cur += c;
      }
      out.push(cur); return out.map(function (s) { return s.trim(); });
    }
    var m = line.match(/"[^"]*"|\S+/g) || [];
    return m.map(function (s) { return s.replace(/^"|"$/g, '').trim(); });
  }
  function parsePnp(text) {
    var lines = text.split(/\r?\n/), hi = -1;
    for (var i = 0; i < lines.length; i++) if (/designator/i.test(lines[i])) { hi = i; break; }
    if (hi < 0) throw new Error('В Pick&Place не найдена строка заголовка с колонкой Designator');
    var sep = lines[hi].indexOf(',') >= 0 ? ',' : 'ws';
    var H = splitRow(lines[hi], sep).map(function (h) { return h.toLowerCase(); });
    function col(re) { for (var k = 0; k < H.length; k++) if (re.test(H[k])) return k; return -1; }
    var cD = col(/designator/), cL = col(/layer|side/), cC = col(/^comment$|^value$|comment|value/), cF = col(/footprint|pattern|package/), cDe = col(/description/);
    var cX = col(/center-?x|mid\s*x|^x\b|center x|pos.?x/), cY = col(/center-?y|mid\s*y|^y\b|center y|pos.?y/);
    if (cX < 0) cX = col(/ref.?x/); if (cY < 0) cY = col(/ref.?y/);
    var unit = /\(mm\)/.test(lines[hi].toLowerCase()) || /units used\s*=\s*mm/i.test(lines.slice(0, hi).join('\n')) ? 'mm' : 'mil';
    var comps = [];
    for (var j = hi + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      var r = splitRow(lines[j], sep);
      if (!r[cD]) continue;
      comps.push({ ref: cleanRef(r[cD]), bottom: cL >= 0 ? /^b/i.test(r[cL]) || /bottom/i.test(r[cL]) : false,
                   x: toMil(r[cX], unit), y: toMil(r[cY], unit),
                   value: cC >= 0 ? r[cC] || '' : '', footprint: cF >= 0 ? r[cF] || '' : '', desc: cDe >= 0 ? r[cDe] || '' : '' });
    }
    return { comps: comps, info: comps.length + ' компонентов (единицы: ' + unit + ')' };
  }

  /* ---------- Gerber outline ---------- */
  function parseGerber(text) {
    var fs = text.match(/%FS[LT]?[AI]?X(\d)(\d)Y(\d)(\d)\*%/);
    var dec = fs ? +fs[2] : 4, decY = fs ? +fs[4] : 4;
    var unit = /%MOMM\*%/.test(text) ? 'mm' : 'in';
    var k = unit === 'mm' ? MM : 1000;
    var cx = 0, cy = 0, mode = 1, segs = [], cur = null;
    var cmds = text.replace(/%[^%]*%/g, '').split('*');
    for (var i = 0; i < cmds.length; i++) {
      var c = cmds[i].replace(/\s+/g, '');
      if (!c) continue;
      var g = c.match(/G0?([123])(?!\d)/); if (g) mode = +g[1];
      var mx = c.match(/X([+-]?\d+)/), my = c.match(/Y([+-]?\d+)/), mi = c.match(/I([+-]?\d+)/), mj = c.match(/J([+-]?\d+)/);
      var d = c.match(/D0?([123])(?!\d)/);
      var nx = mx ? parseInt(mx[1], 10) / Math.pow(10, dec) * k : cx;
      var ny = my ? parseInt(my[1], 10) / Math.pow(10, decY) * k : cy;
      if (!d && (mx || my)) d = [0, '1'];
      if (!d) continue;
      if (d[1] === '2') { cur = [[nx, ny]]; segs.push(cur); }
      else if (d[1] === '1') {
        if (!cur) { cur = [[cx, cy]]; segs.push(cur); }
        if (mode === 1) cur.push([nx, ny]);
        else {
          var ox = cx + (mi ? parseInt(mi[1], 10) / Math.pow(10, dec) * k : 0);
          var oy = cy + (mj ? parseInt(mj[1], 10) / Math.pow(10, decY) * k : 0);
          var r = Math.hypot(cx - ox, cy - oy), a0 = Math.atan2(cy - oy, cx - ox), a1 = Math.atan2(ny - oy, nx - ox);
          var sw = a1 - a0;
          if (mode === 3) { while (sw <= 0) sw += 2 * Math.PI; } else { while (sw >= 0) sw -= 2 * Math.PI; }
          for (var s = 1, ns = Math.max(8, Math.ceil(Math.abs(sw) / 0.026)); s <= ns; s++) cur.push([ox + r * Math.cos(a0 + sw * s / ns), oy + r * Math.sin(a0 + sw * s / ns)]);
          cur[cur.length - 1] = [nx, ny];
        }
      }
      cx = nx; cy = ny;
    }
    var lines = chain(segs.filter(function (s) { return s.length > 1; }));
    if (!lines.length) throw new Error('В Gerber не найдено линий контура');
    lines.sort(function (a, b) { return bboxArea(b) - bboxArea(a); });
    var perimeter = closeLoop(lines[0]);
    var inner = lines.slice(1).filter(function (line) {
      var a = line[0], b = line[line.length - 1];
      return line.length >= 4 && Math.hypot(a[0] - b[0], a[1] - b[1]) < 1 &&
        line.every(function (q) { return inOutline(perimeter, q[0], q[1]); });
    });
    return { outline: perimeter, cutPaths: inner.map(function (line) { return closeLoop(line); }), info: segs.length + ' отрезков, контур ' + lines[0].length + ' точек' };
  }
  function bboxArea(p) {
    var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    p.forEach(function (q) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); });
    return (x1 - x0) * (y1 - y0);
  }
  function chain(segs) {
    var tol = 1, res = [];
    function close(a, b) { return Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol; }
    segs = segs.slice();
    while (segs.length) {
      var line = segs.shift().slice(), grown = true;
      while (grown) {
        grown = false;
        for (var i = 0; i < segs.length; i++) {
          var s = segs[i];
          if (close(line[line.length - 1], s[0])) line = line.concat(s.slice(1));
          else if (close(line[line.length - 1], s[s.length - 1])) line = line.concat(s.slice().reverse().slice(1));
          else if (close(line[0], s[s.length - 1])) line = s.slice(0, -1).concat(line);
          else if (close(line[0], s[0])) line = s.slice().reverse().slice(0, -1).concat(line);
          else continue;
          segs.splice(i, 1); grown = true; break;
        }
      }
      res.push(line);
    }
    return res;
  }

  /* ---------- build board model ---------- */
  function build(src) {
    // src: {pins: parsed ascii/ipc result or null, pnp: parsed pnp or null, outline: gerber result or null}
    var warnings = [];
    var parts = (src.pins ? src.pins.parts : []).map(function (p) {
      return { ref: p.ref, bottom: p.bottom, smd: p.smd, pins: p.pins.map(function (q) { return Object.assign({}, q); }), fromPnp: false, free: !!p.free, bodies: p.bodies, rot: p.rot,
               value: p.value || '', footprint: p.footprint || '', desc: p.desc || '' };
    });
    var byRef = {}; parts.forEach(function (p) { byRef[p.ref] = p; });
    if (src.pnp) {
      var added = 0;
      src.pnp.comps.forEach(function (c) {
        var p = byRef[c.ref];
        if (p) { p.bottom = c.bottom; }
        else if (isFinite(c.x) && isFinite(c.y)) {
          p = { ref: c.ref, bottom: c.bottom, smd: true, fromPnp: true, value: '', footprint: '', desc: '',
                pins: [{ x: c.x, y: c.y, net: 'UNCONNECTED', name: '1', r: NaN }] };
          parts.push(p); byRef[c.ref] = p; added++;
        }
      });
      if (added && src.pins) warnings.push(added + ' компонентов без пинов — показаны точкой в центре.');
      if (added && !src.pins) warnings.push('Без файла с пинами (PCB ASCII или IPC-D-356A) детали показаны только точками, цепей не будет.');
    }
    if (src.pnp) applyMeta(parts, src.pnp.comps);
    if (src.bom) applyMeta(parts, src.bom.comps);
    parts = parts.filter(function (p) {
      p.pins = p.pins.filter(function (q) { return isFinite(q.x) && isFinite(q.y); });
      return p.pins.length > 0;
    });
    if (!parts.length) throw new Error('Нет ни одной детали с координатами. Нужен файл платы: .PcbDoc (или PCB ASCII / IPC-D-356A).');
    parts.forEach(function (p) {
      p.pins.sort(function (a, b) { return natCmp(a.name, b.name); });
      if (!p.ref) p.ref = 'NOREF';
    });
    var outline = (src.outline && src.outline.outline) || (src.pins && src.pins.outline) || null;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    function ext(x, y) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    parts.forEach(function (p) { p.pins.forEach(function (q) { ext(q.x, q.y); }); });
    if (!outline) {
      var m = 60;
      outline = [[x0 - m, y0 - m], [x1 + m, y0 - m], [x1 + m, y1 + m], [x0 - m, y1 + m], [x0 - m, y0 - m]];
      warnings.push('Контур платы не найден — нарисован прямоугольник по габаритам пинов. Добавьте Gerber контура (GKO/GM1), если нужен точный.');
    } else {
      var ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity, out = 0, tot = 0;
      outline.forEach(function (q) { ox0 = Math.min(ox0, q[0]); oy0 = Math.min(oy0, q[1]); ox1 = Math.max(ox1, q[0]); oy1 = Math.max(oy1, q[1]); });
      parts.forEach(function (p) { p.pins.forEach(function (q) { tot++; if (q.x < ox0 - 20 || q.x > ox1 + 20 || q.y < oy0 - 20 || q.y > oy1 + 20) out++; }); });
      if (out > tot * 0.2) warnings.push(out + ' из ' + tot + ' пинов лежат вне контура — похоже, у контура и пинов разное начало координат или единицы.');
    }
    outline.forEach(function (q) { ext(q[0], q[1]); });
    // shift so everything is positive, integer mils
    var dx = -x0 + 10, dy = -y0 + 10;
    parts.forEach(function (p) {
      p.pins.forEach(function (q) { q.x += dx; q.y += dy; });
      if (p.bodies) p.bodies = p.bodies.map(function (b) { return Object.assign({}, b, { x: b.x + dx, y: b.y + dy, poly: b.poly.map(function (v) { return [v[0] + dx, v[1] + dy]; }) }); }); // 3D bodies move with the pads
    });
    outline = outline.map(function (q) { return [q[0] + dx, q[1] + dy]; });
    var holes = (src.pins && src.pins.holes || []).map(function (h) { return [h[0] + dx, h[1] + dy, h[2]]; }); // 3D: drilled holes move too
    var panel = src.pins && src.pins.panel;
    function shift(path) { return path.map(function (q) { return [q[0] + dx, q[1] + dy]; }); }
    if (panel) panel = { outline: shift(panel.outline), paths: panel.paths.map(shift) };
    var routed = src.outline && src.outline.cutPaths;
    var cutPaths = (routed && routed.length ? routed : (src.pins && src.pins.cutPaths || [])).map(function (path) {
      return path.map(function (q) { return [q[0] + dx, q[1] + dy]; });
    });
    var cutouts = (routed && routed.length ? [] : (src.pins && src.pins.cutouts || [])).map(function (h) { return [h[0] + dx, h[1] + dy, h[2]]; });
    var nets = {};
    parts.forEach(function (p) { p.pins.forEach(function (q) { nets[q.net] = 1; }); });
    return { parts: parts, outline: outline, warnings: warnings, holes: holes, panel: panel, cutPaths: cutPaths, cutouts: cutouts, w: x1 - x0 + 20, h: y1 - y0 + 20,
             nPins: parts.reduce(function (s, p) { return s + p.pins.length; }, 0),
             nNets: Object.keys(nets).filter(function (n) { return n !== 'UNCONNECTED'; }).length };
  }
  function natCmp(a, b) {
    var re = /(\d+)|(\D+)/g, A = String(a).match(re) || [], B = String(b).match(re) || [];
    for (var i = 0; i < Math.min(A.length, B.length); i++) {
      var x = A[i], y = B[i];
      if (/^\d/.test(x) && /^\d/.test(y)) { if (+x !== +y) return +x - +y; }
      else if (x !== y) return x < y ? -1 : 1;
    }
    return A.length - B.length;
  }


  /* ---------- BOM (values only) ---------- */
  function parseBom(text) {
    var lines = text.split(/\r?\n/), hi = -1;
    for (var i = 0; i < lines.length; i++) if (/designator/i.test(lines[i])) { hi = i; break; }
    if (hi < 0) throw new Error('В BOM не найдена колонка Designator');
    var sep = lines[hi].indexOf(',') >= 0 ? ',' : (lines[hi].indexOf(';') >= 0 ? ';' : (lines[hi].indexOf('\t') >= 0 ? '\t' : ','));
    function split(l) { return sep === ',' ? splitRow(l, ',') : l.split(sep).map(function (x) { return x.replace(/^"|"$/g, '').trim(); }); }
    var H = split(lines[hi]).map(function (h) { return h.toLowerCase(); });
    function col(re) { for (var k = 0; k < H.length; k++) if (re.test(H[k])) return k; return -1; }
    var cD = col(/designator/), cC = col(/^comment$|^value$/); if (cC < 0) cC = col(/comment|value/);
    var cF = col(/footprint|pattern|package/), cDe = col(/description/);
    var comps = [];
    for (var j = hi + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      var r = split(lines[j]); if (!r[cD]) continue;
      r[cD].split(/[,;\s]+/).forEach(function (ref) {
        ref = cleanRef(ref); if (!ref) return;
        comps.push({ ref: ref, value: cC >= 0 ? r[cC] || '' : '', footprint: cF >= 0 ? r[cF] || '' : '', desc: cDe >= 0 ? r[cDe] || '' : '' });
      });
    }
    return { comps: comps, info: comps.length + ' позиций с номиналами' };
  }
  /* Merge value/footprint/description into parts (in place). Returns number of parts updated. */
  function applyMeta(parts, comps) {
    var by = {}; comps.forEach(function (c) { by[c.ref.toUpperCase()] = c; });
    var n = 0;
    parts.forEach(function (p) {
      var c = by[String(p.ref).toUpperCase()]; if (!c) return;
      if (c.value) p.value = c.value; if (c.footprint) p.footprint = c.footprint; if (c.desc) p.desc = c.desc;
      n++;
    });
    return n;
  }

  /* ---------- readers for finished boardview files ---------- */
  function finalize(parts, outline) {
    parts = parts.filter(function (p) { return p.pins.length; });
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    function ext(x, y) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    parts.forEach(function (p) { p.pins.forEach(function (q) { ext(q.x, q.y); }); });
    if (!outline || outline.length < 3) {
      var m = 60; outline = [[x0 - m, y0 - m], [x1 + m, y0 - m], [x1 + m, y1 + m], [x0 - m, y1 + m], [x0 - m, y0 - m]];
    }
    outline.forEach(function (q) { ext(q[0], q[1]); });
    // estimate pin size where the file has none: half the closest pin spacing inside the part
    parts.forEach(function (p) {
      var need = p.pins.some(function (q) { return !isFinite(q.r); });
      if (!need) return;
      var dmin = Infinity;
      for (var i = 0; i < p.pins.length && i < 200; i++) for (var j = i + 1; j < p.pins.length && j < 200; j++) {
        var d = Math.hypot(p.pins[i].x - p.pins[j].x, p.pins[i].y - p.pins[j].y); if (d > 0.5 && d < dmin) dmin = d;
      }
      var r = isFinite(dmin) ? Math.max(4, Math.min(45, dmin * 0.38)) : 18;
      p.pins.forEach(function (q) { if (!isFinite(q.r)) q.r = r; });
    });
    var nets = {};
    parts.forEach(function (p) { p.value = p.value || ''; p.footprint = p.footprint || ''; p.desc = p.desc || '';
      p.pins.forEach(function (q) { nets[q.net] = 1; }); });
    return { parts: parts, outline: outline, x0: x0, y0: y0, w: x1 - x0, h: y1 - y0,
             nPins: parts.reduce(function (s, p) { return s + p.pins.length; }, 0),
             nNets: Object.keys(nets).filter(function (n) { return n !== 'UNCONNECTED'; }).length };
  }
  function decodeBrdIfNeeded(text) {
    if (text.charCodeAt(0) !== 0x23 || text.charCodeAt(1) !== 0xe2) return text;
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var x = text.charCodeAt(i);
      if (x === 13 || x === 10 || !x) { out += text[i]; continue; }
      out += String.fromCharCode((~(((x >> 6) & 3) | (x << 2))) & 255);
    }
    return out;
  }
  function readBrd(text) {
    text = decodeBrdIfNeeded(text);
    var blk = 0, parts = [], pins = [], nails = [], outline = [];
    var H = { 'str_length:': 1, 'var_data:': 2, 'format:': 3, 'parts:': 4, 'pins1:': 4, 'pins:': 5, 'pins2:': 5, 'nails:': 6 };
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].trim(); if (!l) continue;
      var hk = H[l.toLowerCase()]; if (hk) { blk = hk; continue; }
      var t = l.split(/\s+/);
      if (blk === 3 && t.length >= 2) outline.push([+t[0], +t[1]]);
      else if (blk === 4 && t.length >= 3) {
        var ty = parseInt(t[1], 10);
        parts.push({ ref: t[0], bottom: ty === 2 || ty >= 8, smd: !!(ty & 0xc), end: parseInt(t[2], 10), pins: [] });
      } else if (blk === 5 && t.length >= 4) pins.push({ x: +t[0], y: +t[1], probe: +t[2], part: parseInt(t[3], 10), net: t.slice(4).join('_') });
      else if (blk === 6 && t.length >= 4) nails.push({ probe: +t[0], net: t.slice(4).join('_') });
    }
    if (!parts.length || !pins.length) throw new Error('В .brd не нашлось деталей или пинов');
    var byProbe = {}; nails.forEach(function (n) { if (n.net) byProbe[n.probe] = n.net; });
    var counters = {};
    pins.forEach(function (q) {
      var p = parts[q.part - 1]; if (!p) return;
      var net = q.net || byProbe[q.probe] || 'UNCONNECTED';
      counters[q.part] = (counters[q.part] || 0) + 1;
      p.pins.push({ x: q.x, y: q.y, net: net, name: String(counters[q.part]), r: NaN });
    });
    parts.forEach(function (p) { delete p.end; });
    return finalize(parts, outline);
  }
  function readBvr(text) {
    var parts = [], part = null, pin = null, outline = [];
    text.split(/\r?\n/).forEach(function (raw) {
      var l = raw.trim(); if (!l) return;
      var sp = l.indexOf(' '), key = sp < 0 ? l : l.slice(0, sp), val = sp < 0 ? '' : l.slice(sp + 1).trim();
      switch (key) {
        case 'PART_NAME': part = { ref: val, bottom: false, smd: true, pins: [] }; break;
        case 'PART_SIDE': if (part) part.bottom = val === 'B'; break;
        case 'PART_MOUNT': if (part) part.smd = val === 'SMD'; break;
        case 'PIN_ID': pin = { x: 0, y: 0, net: 'UNCONNECTED', name: '', r: NaN }; break;
        case 'PIN_NUMBER': case 'PIN_NAME': if (pin && !pin.name) pin.name = val; break;
        case 'PIN_ORIGIN': if (pin) { var t = val.split(/\s+/); pin.x = +t[0]; pin.y = +t[1]; } break;
        case 'PIN_RADIUS': if (pin) pin.r = +val; break;
        case 'PIN_NET': if (pin) pin.net = val || 'UNCONNECTED'; break;
        case 'PIN_END': if (part && pin) part.pins.push(pin); pin = null; break;
        case 'PART_END': if (part) parts.push(part); part = null; break;
        case 'OUTLINE_POINTS': var n = val.split(/\s+/).map(Number); for (var i = 0; i + 1 < n.length; i += 2) outline.push([n[i], n[i + 1]]); break;
      }
    });
    if (!parts.length) throw new Error('В .bvr не нашлось деталей');
    return finalize(parts, outline);
  }
  function readJson(text) {
    var d = JSON.parse(text);
    if (!d || !/^altium-boardview/.test(d.format || '')) throw new Error('Это не файл конвертера');
    var parts = d.parts.map(function (p) {
      return { ref: p.ref, bottom: p.side === 'B', smd: !!p.smd, value: p.value || '', footprint: p.footprint || '', desc: p.desc || '', free: !!p.free, rot: p.rot,
               pins: p.pins.map(function (q) { var o = { x: q[0], y: q[1], name: String(q[2]), net: q[3] || 'UNCONNECTED', r: q[4] == null ? NaN : q[4] };
                 if (q[5]) { o.w = q[5][0]; o.h = q[5][1]; o.rot = q[5][2] || 0; o.sh = q[5][3]; o.cr = q[5][4] || 0; } return o; }) };
    });
    var m = finalize(parts, d.outline); m.cutPaths = d.cutPaths || []; m.cutouts = d.cutouts || []; m.title = d.name || ''; return m;
  }
  function writeJson(b, name) {
    function r1(v) { return Math.round(v * 10) / 10; }
    return JSON.stringify({
      format: 'altium-boardview/1', name: name || '', units: 'mil', cutPaths: b.cutPaths, cutouts: b.cutouts,
      outline: b.outline.map(function (q) { return [r1(q[0]), r1(q[1])]; }),
      parts: b.parts.map(function (p) {
        return { ref: p.ref, side: p.bottom ? 'B' : 'T', smd: !!p.smd, free: p.free ? 1 : undefined, rot: p.rot || undefined, value: p.value || '', footprint: p.footprint || '', desc: p.desc || '',
                 pins: p.pins.map(function (q) { var a = [r1(q.x), r1(q.y), q.name, q.net, isFinite(q.r) ? r1(q.r) : null];
                   if (q.sh) a.push([Math.round(q.w * 100) / 100, Math.round(q.h * 100) / 100, Math.round(q.rot * 100) / 100, q.sh, q.cr]); return a; }) };
      })
    });
  }

  /* ---------- unzip (stored + deflate) ---------- */
  function unzip(u8) {
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), eocd = -1;
    for (var i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return Promise.reject(new Error('Повреждённый .zip'));
    var n = dv.getUint16(eocd + 10, true), off = dv.getUint32(eocd + 16, true), jobs = [];
    for (var k = 0; k < n; k++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      var method = dv.getUint16(off + 10, true), csize = dv.getUint32(off + 20, true);
      var nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
      var lho = dv.getUint32(off + 42, true);
      var rawName = u8.subarray(off + 46, off + 46 + nlen), name;
      try { name = new TextDecoder('utf-8', {fatal:true}).decode(rawName); }
      catch (e) { name = new TextDecoder('ibm866').decode(rawName); }
      var dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      var data = u8.subarray(dataStart, dataStart + csize);
      jobs.push((function (name, method, data) {
        if (method === 0) return Promise.resolve({ name: name, data: data });
        if (method === 8 && typeof DecompressionStream !== 'undefined') {
          var ds = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          return new Response(ds).arrayBuffer().then(function (b) { return { name: name, data: new Uint8Array(b) }; });
        }
        return Promise.resolve({ name: name, data: null });
      })(name, method, data));
      off += 46 + nlen + elen + clen;
    }
    return Promise.all(jobs);
  }

  /* ---------- native Altium .PcbDoc (needs PCBDOC from pcbdoc.js) ---------- */
  // A panel may describe a routed slot by its two guide lines and round
  // ends, with the material between facing end caps left as a breakaway tab.
  // Only infer this where both sides of the tab have rows of drilled holes.
  function panelRouts(arcs, guides, holes, parts) {
    var cuts = [];
    if (!guides.length || holes.length < 6) return cuts;
    function slot(axis, mid, r, lo, hi) {
      if (hi < lo) return;
      var x = axis ? 1 : 0, y = 1 - x;
      if (parts.some(function (p) { return p.pins.some(function (q) {
        var u = axis ? q.y : q.x, v = axis ? q.x : q.y;
        return Math.hypot(u - Math.max(lo, Math.min(hi, u)), v - mid) < r;
      }); })) return;
      var ring = [];
      for (var end = 0; end < 2; end++) for (var i = 0; i <= 24; i++) {
        var t = Math.PI * (end + i / 24 - 0.5), q = [];
        q[x] = (end ? lo : hi) + r * Math.cos(t);
        q[y] = mid + r * Math.sin(t);
        ring.push(q);
      }
      ring.push(ring[0]); cuts.push([ring]);
    }
    [0, 1].forEach(function (axis) {
      var u = axis + 1, v = 2 - axis;
      var caps = arcs.filter(function (a) {
        var turn = (a[5] - a[4] + 720) % 360;
        return Math.abs(turn - 180) < 4 && a[3] > 0;
      });
      function facing(a, sign) {
        var t = (a[4] + 90) * Math.PI / 180;
        return sign * (axis ? Math.sin(t) : Math.cos(t)) > 0.995;
      }
      caps.filter(function (a) { return facing(a, 1); }).forEach(function (a) {
        var r = a[3], tol = r * 0.14;
        var b = caps.filter(function (c) {
          return c[0] === a[0] && facing(c, -1) && Math.abs(c[3] - r) < tol &&
            Math.abs(c[v] - a[v]) < tol && c[u] - a[u] > 2*r && c[u] - a[u] < 25*r;
        }).sort(function (c,d) { return c[u] - d[u]; })[0];
        if (!b) return;
        var mid = (a[v] + b[v]) / 2;
        function rail(sign) {
          var side = mid + sign * r;
          if (holes.filter(function (h) {
            return h[2] < r && Math.abs(h[v-1] - side) < tol && h[u-1] > a[u] && h[u-1] < b[u];
          }).length < 3) return;
          return guides.find(function (s) {
            return Math.abs(s[v] - side) < tol && Math.abs(s[v+2] - side) < tol &&
              Math.min(s[u],s[u+2]) <= a[u] + tol && Math.max(s[u],s[u+2]) >= b[u] - tol;
          });
        }
        var left = rail(-1), right = rail(1);
        if (!left || !right || left[0] !== right[0]) return;
        var low = Math.max(Math.min(left[u],left[u+2]), Math.min(right[u],right[u+2]));
        var high = Math.min(Math.max(left[u],left[u+2]), Math.max(right[u],right[u+2]));
        // Opposite caps at a panel edge form a semicircular notch.
        slot(axis, mid, r, low < a[u]-tol ? low : a[u], a[u]);
        slot(axis, mid, r, b[u], high > b[u]+tol ? high : b[u]);
      });
    });
    return cuts;
  }
  function parsePcbDoc(u8) {
    var P = typeof PCBDOC !== 'undefined' ? PCBDOC : require('./pcbdoc.js');
    var r = P.parse(u8);
    var ol = r.board ? asciiOutline(r.board) : null;
    var paths = (r.regions || []).map(vertexLoop).filter(Boolean);
    var circles = findCutouts(ol, r.edgeArcs || [], r.edgeSegs || [], r.parts, r.holes, paths);
    var panel = null;
    if (ol) {
      var routes = panelRouts(r.edgeArcs, r.guides || [], r.holes, r.parts);
      if (routes.length || paths.length) {
        // Clip at the outside edge and merge intersecting slots before triangulation.
        var clip = typeof polygonClipping !== 'undefined' ? polygonClipping : require('./vendor/polygon-clipping.js');
        try {
          var result = clip.difference.apply(null, [[ol]].concat(paths.map(function (p) { return [p]; }), routes));
          if (result.length === 1) {
            if (routes.length) panel = { outline: result[0][0], paths: result[0].slice(1) };
            else { ol = result[0][0]; paths = result[0].slice(1); }
          }
        } catch (e) { /* Keep native outlines if optional guides are malformed. */ }
      }
    }
    return { panel: panel, cutPaths: paths, parts: r.parts, outline: ol, info: r.info, holes: r.holes, cutouts: circles };
  }

  /* ---------- writers ---------- */
  function R(v) { return Math.round(v); }
  function safe(s, d) { s = String(s || '').replace(/\s+/g, '_'); return s || d; }
  function writeBrd(b) {
    // Nets are numbered; each pin's probe field points at its net, and one nail per net carries the name
    // (the layout found in laptop .brd files; some viewers read net names only from Nails).
    var netId = {}, nails = [], n = 0;
    b.parts.forEach(function (p) {
      p.pins.forEach(function (q) {
        var net = safe(q.net, 'UNCONNECTED');
        if (net === 'UNCONNECTED' || netId[net]) return;
        netId[net] = ++n;
        nails.push(n + ' ' + R(q.x) + ' ' + R(q.y) + ' ' + (p.bottom ? 2 : 1) + ' ' + net);
      });
    });
    var L = ['str_length:', '0', 'var_data:', b.outline.length + ' ' + b.parts.length + ' ' + b.nPins + ' ' + nails.length, 'Format:'];
    b.outline.forEach(function (q) { L.push(R(q[0]) + ' ' + R(q[1])); });
    L.push('Parts:');
    var end = 0;
    b.parts.forEach(function (p) {
      end += p.pins.length;
      var type = p.bottom ? (p.smd ? 10 : 2) : (p.smd ? 5 : 1);
      L.push(safe(p.ref, 'NOREF') + ' ' + type + ' ' + end);
    });
    L.push('Pins:');
    b.parts.forEach(function (p, i) {
      p.pins.forEach(function (q) {
        var net = safe(q.net, 'UNCONNECTED');
        L.push(R(q.x) + ' ' + R(q.y) + ' ' + (netId[net] || -99) + ' ' + (i + 1) + ' ' + net);
      });
    });
    L.push('Nails:');
    L = L.concat(nails);
    return L.join('\r\n') + '\r\n';
  }
  function writeBvr(b) {
    var L = ['BVRAW_FORMAT_3', ''];
    b.parts.forEach(function (p) {
      var side = p.bottom ? 'B' : 'T', ref = safe(p.ref, 'NOREF');
      L.push('PART_NAME ' + ref, '   PART_SIDE ' + side, '   PART_ORIGIN 0.000 0.000',
             '   PART_MOUNT ' + (p.smd ? 'SMD' : 'THT'), '');
      p.pins.forEach(function (q, k) {
        var nm = safe(q.name, String(k + 1));
        L.push('   PIN_ID ' + ref + '-' + nm, '      PIN_NUMBER ' + nm, '      PIN_NAME ' + nm,
               '      PIN_SIDE ' + side, '      PIN_ORIGIN ' + R(q.x) + ' ' + R(q.y),
               '      PIN_RADIUS ' + Math.max(4, R(isFinite(q.r) ? q.r : 12)),
               '      PIN_NET ' + safe(q.net, 'UNCONNECTED'), '      PIN_TYPE 2', '      PIN_COMMENT', '   PIN_END', '');
      });
      L.push('PART_END', '');
    });
    L.push('OUTLINE_POINTS ' + b.outline.map(function (q) { return R(q[0]) + ' ' + R(q[1]); }).join(' '));
    return L.join('\r\n') + '\r\n';
  }

  /* Validate a BRD text the way OpenBoardView's parser does. */
  function checkBrd(text) {
    var blk = 0, nf = 0, np = 0, npin = 0, nn = 0, c = { f: 0, p: 0, q: 0, n: 0 };
    var H = { 'str_length:': 1, 'var_data:': 2, 'Format:': 3, 'Parts:': 4, 'Pins:': 5, 'Nails:': 6 };
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i].trim(); if (!l) continue;
      if (H[l]) { blk = H[l]; continue; }
      var t = l.split(/\s+/);
      if (blk === 2) { nf = +t[0]; np = +t[1]; npin = +t[2]; nn = +t[3] || 0; }
      else if (blk === 3) { if (c.f >= nf || t.length !== 2) return 'Format, строка ' + (i + 1); c.f++; }
      else if (blk === 4) { if (c.p >= np || t.length !== 3 || +t[2] > npin) return 'Parts, строка ' + (i + 1); c.p++; }
      else if (blk === 5) { if (c.q >= npin || t.length !== 5 || +t[3] > np) return 'Pins, строка ' + (i + 1); c.q++; }
      else if (blk === 6) { if (c.n >= nn || t.length !== 5) return 'Nails, строка ' + (i + 1); c.n++; }
    }
    if (c.f !== nf || c.p !== np || c.q !== npin || c.n !== nn) return 'счётчики не совпадают';
    return null;
  }

  /* ---------- tiny ZIP (store) ---------- */
  var CRC = (function () { var t = []; for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { var c = 0xFFFFFFFF; for (var i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zip(files) { // [{name, text}]
    var enc = new TextEncoder(), chunks = [], central = [], off = 0;
    function u16(v) { return [v & 255, (v >>> 8) & 255]; }
    function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
    files.forEach(function (f) {
      var name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
      var head = [].concat(u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0));
      chunks.push(new Uint8Array(head), name, data);
      central.push([].concat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(off)), name);
      off += head.length + name.length + data.length;
    });
    var cdStart = off, cdLen = 0;
    central.forEach(function (c, i) { var h = i % 2 === 0 ? new Uint8Array(c) : c; chunks.push(h); cdLen += h.length; });
    chunks.push(new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cdLen), u32(cdStart), u16(0))));
    var total = chunks.reduce(function (s, c) { return s + c.length; }, 0), out = new Uint8Array(total), p = 0;
    chunks.forEach(function (c) { out.set(c, p); p += c.length; });
    return out;
  }

  return { detect: detect, parseAscii: parseAscii, parseIpc356: parseIpc356, parsePnp: parsePnp, parseGerber: parseGerber,
           parseBom: parseBom, applyMeta: applyMeta, readBrd: readBrd, readBvr: readBvr, readJson: readJson, writeJson: writeJson,
           unzip: unzip, finalize: finalize, build: build, asciiOutline: asciiOutline, parsePcbDoc: parsePcbDoc, writeBrd: writeBrd, writeBvr: writeBvr, checkBrd: checkBrd, zip: zip, crc32: crc32, chain: chain };
})();
if (typeof module !== 'undefined') module.exports = BV;
