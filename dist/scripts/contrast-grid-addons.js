/*
 * Contrast Grid add-ons: CSV import + SVG export.
 * Standalone. Reads the rendered grid, does not modify EightShapes.* internals.
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* shared helpers                                                      */
  /* ------------------------------------------------------------------ */

  var HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

  function normalizeHex(raw) {
    if (raw === null || typeof raw === "undefined") return null;
    var v = String(raw).trim();
    if (!HEX_RE.test(v)) return null;
    v = v.replace(/^#/, "");
    if (v.length === 3) {
      v = v[0] + v[0] + v[1] + v[1] + v[2] + v[2];
    }
    return "#" + v.toUpperCase();
  }

  function hexToRgb(hex) {
    var h = normalizeHex(hex);
    if (!h) return null;
    return {
      r: parseInt(h.substr(1, 2), 16),
      g: parseInt(h.substr(3, 2), 16),
      b: parseInt(h.substr(5, 2), 16),
    };
  }

  // WCAG 2.0 relative luminance
  function luminance(hex) {
    var c = hexToRgb(hex);
    if (!c) return 0;
    var channel = function (v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  }

  function contrastRatio(hexA, hexB) {
    var a = luminance(hexA),
      b = luminance(hexB),
      light = Math.max(a, b),
      dark = Math.min(a, b);
    return (light + 0.05) / (dark + 0.05);
  }

  function rgbStringToHex(str) {
    if (!str) return null;
    if (str.charAt(0) === "#") return normalizeHex(str);
    var m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(str);
    if (!m) return null;
    var toHex = function (n) {
      var s = parseInt(n, 10).toString(16);
      return s.length === 1 ? "0" + s : s;
    };
    return ("#" + toHex(m[1]) + toHex(m[2]) + toHex(m[3])).toUpperCase();
  }

  function escapeXml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function downloadBlob(content, filename, mime) {
    var blob = new Blob([content], { type: mime }),
      url = URL.createObjectURL(blob),
      a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function todayStamp() {
    var d = new Date(),
      p = function (n) {
        return n < 10 ? "0" + n : "" + n;
      };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
  }

  /* ------------------------------------------------------------------ */
  /* CSV parsing                                                         */
  /* ------------------------------------------------------------------ */

  // Full-ish CSV: quoted fields, embedded commas/newlines, doubled quotes.
  function parseCsv(text) {
    text = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");

    var rows = [],
      row = [],
      field = "",
      inQuotes = false,
      i = 0;

    while (i < text.length) {
      var ch = text[i];

      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          inQuotes = false;
          i++;
          continue;
        }
        field += ch;
        i++;
        continue;
      }

      if (ch === '"') {
        inQuotes = true;
        i++;
        continue;
      }
      if (ch === ",") {
        row.push(field);
        field = "";
        i++;
        continue;
      }
      if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        i++;
        continue;
      }
      field += ch;
      i++;
    }

    row.push(field);
    rows.push(row);

    // drop fully empty trailing rows
    return rows.filter(function (r) {
      return r.some(function (c) {
        return String(c).trim() !== "";
      });
    });
  }

  var NAME_HEADER_RE = /^(name|label|title|colou?r ?name|swatch|token)$/i;
  var HEX_HEADER_RE = /^(hex|hex ?code|hex ?value|hex ?colou?r|colou?r ?hex)$/i;
  var GROUP_HEADER_RE = /^(folder|group|palette|category|family|set)$/i;

  // Pick the column whose VALUES look most like hex codes. Headers are a tiebreak,
  // not the decision, so oddly-labelled exports still work.
  function detectColumns(rows) {
    var header = rows[0].map(function (h) {
        return String(h).trim();
      }),
      body = rows.slice(1),
      colCount = header.length,
      best = { index: -1, score: 0 },
      c,
      r;

    for (c = 0; c < colCount; c++) {
      var total = 0,
        hits = 0;
      for (r = 0; r < body.length; r++) {
        var v = String(body[r][c] || "").trim();
        if (!v) continue;
        total++;
        if (HEX_RE.test(v)) hits++;
      }
      if (!total) continue;
      var score = hits / total;
      if (HEX_HEADER_RE.test(header[c])) score += 0.5;
      if (score > best.score && hits > 0) {
        best = { index: c, score: score };
      }
    }

    if (best.index === -1) return null;

    // Name column: prefer an explicit header, else the first text column that
    // is not the hex column and is not mostly numeric.
    var nameIndex = -1;
    for (c = 0; c < colCount; c++) {
      if (c === best.index) continue;
      if (NAME_HEADER_RE.test(header[c])) {
        nameIndex = c;
        break;
      }
    }
    if (nameIndex === -1) {
      for (c = 0; c < colCount; c++) {
        if (c === best.index) continue;
        var textish = 0,
          seen = 0;
        for (r = 0; r < body.length; r++) {
          var val = String(body[r][c] || "").trim();
          if (!val) continue;
          seen++;
          if (!/^-?\d+(\.\d+)?$/.test(val) && !HEX_RE.test(val)) textish++;
        }
        if (seen && textish / seen > 0.6) {
          nameIndex = c;
          break;
        }
      }
    }

    var groupIndex = -1;
    for (c = 0; c < colCount; c++) {
      if (c === best.index || c === nameIndex) continue;
      if (GROUP_HEADER_RE.test(header[c])) {
        groupIndex = c;
        break;
      }
    }

    return {
      hex: best.index,
      name: nameIndex,
      group: groupIndex,
      header: header,
    };
  }

  function buildColorLines(rows, cols) {
    var body = rows.slice(1),
      entries = [],
      seenHex = Object.create(null),
      nameCounts = Object.create(null),
      skipped = 0,
      duplicates = 0;

    body.forEach(function (r) {
      var hex = normalizeHex(r[cols.hex]);
      if (!hex) {
        skipped++;
        return;
      }
      if (seenHex[hex]) {
        duplicates++;
        return;
      }
      seenHex[hex] = true;

      var name = cols.name > -1 ? String(r[cols.name] || "").trim() : "";
      var group = cols.group > -1 ? String(r[cols.group] || "").trim() : "";

      // The app treats everything after the first comma as the label, so a
      // comma inside a name would be harmless but confusing. Swap for a slash.
      name = name.replace(/,/g, " /");
      group = group.replace(/,/g, " /");

      entries.push({ hex: hex, name: name, group: group });
      if (name) nameCounts[name] = (nameCounts[name] || 0) + 1;
    });

    var distinctGroups = [];
    entries.forEach(function (e) {
      if (e.group && distinctGroups.indexOf(e.group) === -1) {
        distinctGroups.push(e.group);
      }
    });
    // One group is not a grouping, so headers only earn their place at two.
    var useGroupHeaders = distinctGroups.length > 1;

    var lines = [],
      lastGroup = false;

    entries.forEach(function (e) {
      if (useGroupHeaders && e.group !== lastGroup) {
        if (lines.length) lines.push("");
        lines.push(GROUP_PREFIX + " " + (e.group || "Ungrouped"));
        lastGroup = e.group;
      }
      var label = e.name;
      // Without headers to separate them, a repeated name needs its group
      // to stay distinguishable.
      if (!useGroupHeaders && label && nameCounts[label] > 1 && e.group) {
        label = e.group + " " + label;
      }
      lines.push(label ? e.hex + ", " + label : e.hex);
    });

    return {
      lines: lines,
      count: entries.length,
      skipped: skipped,
      duplicates: duplicates,
      groups: useGroupHeaders ? distinctGroups.length : 0,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Groups                                                             */
  /* ------------------------------------------------------------------ */

  // Groups live in the textarea as "## Name" lines. The app's own parser is
  // anchored with ^ and needs a line to start with hex characters, so a
  // "##"-prefixed line is invisible to it. That keeps grouping inside the
  // field the persistent URL already serialises, so it survives a reload and
  // a shared link, and stays hand-editable.
  var GROUP_PREFIX = "##";
  var GROUP_LINE_RE = /^#{2,}\s*(.+?)\s*$/;
  var COLOR_LINE_RE = /^(#?[A-Fa-f0-9]{6}|#?[A-Fa-f0-9]{3})\s*(?:,|$)/;

  function parseGroupMap(text) {
    var map = Object.create(null),
      current = null,
      hasGroups = false;

    String(text || "")
      .split("\n")
      .forEach(function (line) {
        var t = line.trim();
        if (!t) return;
        var g = GROUP_LINE_RE.exec(t);
        if (g) {
          current = g[1];
          hasGroups = true;
          return;
        }
        var c = COLOR_LINE_RE.exec(t);
        if (c) {
          var h = normalizeHex(c[1]);
          if (h) map[h] = current;
        }
      });

    return { map: map, hasGroups: hasGroups };
  }

  function currentGroupMaps() {
    var fgEl = document.getElementById("es-color-form__foreground-colors"),
      bgEl = document.getElementById("es-color-form__background-colors"),
      fg = parseGroupMap(fgEl ? fgEl.value : ""),
      bg = parseGroupMap(bgEl ? bgEl.value : "");

    // The grid reuses the foreground set for rows when no background colors
    // are given, so the grouping has to fall back the same way.
    if (!Object.keys(bg.map).length) bg = fg;
    return { fg: fg, bg: bg };
  }

  function groupOf(map, el) {
    if (!el) return null;
    var h = normalizeHex(el.getAttribute("data-hex"));
    return (h && map[h]) || null;
  }

  function gridColumnCells() {
    return [].slice.call(
      document.querySelectorAll(
        ".es-contrast-grid__foreground-key .es-contrast-grid__foreground-key-cell"
      )
    );
  }

  function gridRows() {
    return [].slice
      .call(
        document.querySelectorAll(
          ".es-contrast-grid__content .es-contrast-grid__content-row"
        )
      )
      .filter(function (tr) {
        return tr.id !== "es-contrast-grid__content-row-template";
      });
  }

  // Group starts come from the order currently on screen, not from the
  // import order, so dragging a row or column into another group re-derives
  // the bands instead of leaving them stranded.
  function groupStarts(groups) {
    return groups.map(function (g, i) {
      return !!g && (i === 0 || g !== groups[i - 1]);
    });
  }

  // Sorting a row or column makes the app rewrite the field from the grid,
  // and it only ever writes hex and label, which would drop every "##" line.
  // Remembering hex -> group lets the headers be put back afterwards.
  var groupMemory = Object.create(null);

  // replace: the user typed, so the field is authoritative and clearing the
  // headers must clear the memory too. Otherwise merge, because the app
  // fills the field programmatically (from the URL, or after a sort) and
  // those passes must never look like a deliberate removal.
  function rememberGroups(replace, maps) {
    maps = maps || currentGroupMaps();
    var found = maps.fg.hasGroups || maps.bg.hasGroups;
    if (replace) groupMemory = Object.create(null);
    if (!found) return;
    [maps.fg, maps.bg].forEach(function (m) {
      if (!m.hasGroups) return;
      Object.keys(m.map).forEach(function (h) {
        if (m.map[h]) groupMemory[h] = m.map[h];
      });
    });
  }

  function restoreGroupHeaders(inputName) {
    var el = document.getElementById("es-color-form__" + inputName + "-colors");
    if (!el || !Object.keys(groupMemory).length) return false;

    var lines = el.value.split("\n"),
      out = [],
      last = false,
      touched = false;

    lines.forEach(function (line) {
      var t = line.trim();
      if (!t) return;
      // The app has just rewritten this field, so anything left is a colour.
      var c = COLOR_LINE_RE.exec(t);
      if (!c) {
        out.push(line);
        return;
      }
      var h = normalizeHex(c[1]),
        g = (h && groupMemory[h]) || null;
      if (g !== last) {
        if (out.length) out.push("");
        out.push(GROUP_PREFIX + " " + (g || "Ungrouped"));
        last = g;
        touched = true;
      }
      out.push(line);
    });

    if (touched) el.value = out.join("\n");
    return touched;
  }

  function groupsHidden() {
    var el = document.getElementById("escg-hide-groups");
    return !!(el && el.checked);
  }

  // The checkbox lives inside the app's own form, so it serialises into the
  // persistent URL along with everything else and comes back on reload.
  function updateFormUrl() {
    if (!window.jQuery) return;
    try {
      window.history.pushState(
        false,
        false,
        "/?" + window.jQuery(".es-color-form").serialize()
      );
    } catch (e) {
      /* history is not available in some embedded contexts */
    }
  }

  function showHideGroupsControl(show) {
    var wrap = document.getElementById("escg-hide-groups-wrapper");
    if (wrap) wrap.style.display = show ? "" : "none";
  }

  function injectHideGroupsControl() {
    var content = document.querySelector(".es-color-form__content");
    if (!content || document.getElementById("escg-hide-groups")) return;

    var wrap = document.createElement("div");
    wrap.className = "es-color-form__field-wrapper escg-hide-groups";
    wrap.id = "escg-hide-groups-wrapper";
    wrap.style.display = "none";
    wrap.innerHTML =
      '<label class="escg-hide-groups__label" for="escg-hide-groups">' +
      '<input type="checkbox" id="escg-hide-groups" name="escg-hide-groups"' +
      ' value="1" class="escg-hide-groups__input">' +
      '<span class="escg-hide-groups__box" aria-hidden="true"></span>' +
      '<span class="escg-hide-groups__text">Hide groups</span>' +
      "</label>";
    content.appendChild(wrap);

    // The app deserialises the URL during its own init, which may already
    // have run, so the state is read here rather than relying on that.
    var input = document.getElementById("escg-hide-groups");
    if (/[?&]escg-hide-groups=1(&|$)/.test(location.search)) input.checked = true;

    input.addEventListener("change", function () {
      decorateGroups();
      updateFormUrl();
    });
  }

  function clearDecoration() {
    var table = document.querySelector(".es-contrast-grid__table"),
      inner = document.querySelector(".es-contrast-grid__inner");
    if (table) {
      [].forEach.call(
        table.querySelectorAll(".escg-sep-row, .escg-sep-cell, .escg-sep-head"),
        function (el) {
          el.parentNode.removeChild(el);
        }
      );
    }
    if (inner) {
      [].forEach.call(inner.querySelectorAll(".escg-sep-spine"), function (el) {
        el.parentNode.removeChild(el);
      });
    }
  }

  // The vertical band is an empty gutter column; its label is an overlay
  // positioned across the full table height, because a table cell cannot
  // span the header and the body at once.
  function positionSpines() {
    var inner = document.querySelector(".es-contrast-grid__inner"),
      table = document.querySelector(".es-contrast-grid__table");
    if (!inner || !table) return;

    [].forEach.call(inner.querySelectorAll(".escg-sep-spine"), function (el) {
      el.parentNode.removeChild(el);
    });

    var heads = table.querySelectorAll(".escg-sep-head");
    if (!heads.length) return;

    var innerRect = inner.getBoundingClientRect(),
      tableRect = table.getBoundingClientRect();

    [].forEach.call(heads, function (th) {
      var g = th.getAttribute("data-group");
      if (!g) return;
      var r = th.getBoundingClientRect();
      if (!r.width) return;

      var spine = document.createElement("div");
      spine.className = "escg-sep-spine";
      spine.style.left = r.left - innerRect.left + "px";
      spine.style.top = tableRect.top - innerRect.top + "px";
      spine.style.width = r.width + "px";
      spine.style.height = tableRect.height + "px";

      var span = document.createElement("span");
      span.textContent = g;
      spine.appendChild(span);
      inner.appendChild(spine);
    });
  }

  function decorateGroups() {
    var table = document.querySelector(".es-contrast-grid__table");
    if (!table) return;

    clearDecoration();

    var maps = currentGroupMaps();
    // The field is the live source of truth on every rebuild, including the
    // first one the app builds from the URL, so memory is topped up here.
    rememberGroups(false, maps);

    // Sorting makes the app rewrite the field from the grid with hex and
    // label only, dropping every "##" line. Putting them back here rather
    // than on the sort event keeps it independent of which jQuery handler
    // happens to be bound first.
    if (!maps.fg.hasGroups && !maps.bg.hasGroups && Object.keys(groupMemory).length) {
      var restored =
        restoreGroupHeaders("foreground") | restoreGroupHeaders("background");
      if (restored) maps = currentGroupMaps();
    }

    var hasGroups = maps.fg.hasGroups || maps.bg.hasGroups;
    showHideGroupsControl(hasGroups);
    if (!hasGroups) return;

    // Hiding happens after the restore above, so grouping is not lost by
    // sorting while it is switched off.
    if (groupsHidden()) return;

    var colCells = gridColumnCells(),
      rows = gridRows();
    if (!colCells.length || !rows.length) return;

    var colGroups = colCells.map(function (th) {
        return groupOf(
          maps.fg.map,
          th.querySelector(".es-contrast-grid__key-swatch")
        );
      }),
      rowGroups = rows.map(function (tr) {
        return groupOf(
          maps.bg.map,
          tr.querySelector(
            ".es-contrast-grid__background-key-cell .es-contrast-grid__key-swatch"
          )
        );
      }),
      colStarts = groupStarts(colGroups),
      rowStarts = groupStarts(rowGroups),
      bandCount = 0,
      i;

    // Right to left, so the indexes of the columns still to come stay valid.
    for (i = colStarts.length - 1; i >= 0; i--) {
      if (!colStarts[i]) continue;
      bandCount++;

      var th = document.createElement("th");
      th.className = "escg-sep-head";
      th.setAttribute("data-group", colGroups[i]);
      colCells[i].parentNode.insertBefore(th, colCells[i]);

      /* eslint-disable no-loop-func */
      (function (index) {
        rows.forEach(function (tr) {
          var tds = tr.querySelectorAll(".es-contrast-grid__content-cell"),
            td = document.createElement("td");
          td.className = "escg-sep-cell";
          if (tds[index]) tr.insertBefore(td, tds[index]);
          else tr.appendChild(td);
        });
      })(i);
      /* eslint-enable no-loop-func */
    }

    var totalCols = 1 + colCells.length + bandCount;

    rows.forEach(function (tr, index) {
      if (!rowStarts[index]) return;
      var bandRow = document.createElement("tr"),
        cell = document.createElement("td");
      bandRow.className = "escg-sep-row";
      cell.colSpan = totalCols;
      cell.textContent = rowGroups[index];
      bandRow.appendChild(cell);
      tr.parentNode.insertBefore(bandRow, tr);
    });

    var keyCell = table.querySelector(".es-contrast-grid__key-cell");
    if (keyCell) keyCell.colSpan = totalCols;

    positionSpines();
  }

  /* ------------------------------------------------------------------ */
  /* SVG export                                                          */
  /* ------------------------------------------------------------------ */

  var SVG = {
    colW: 118,
    rowH: 78,
    headerW: 168,
    headerH: 66,
    gap: 2,
    bandW: 30,
    bandH: 28,
    font: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  };

  var PILL_STYLES = {
    AAA: { bg: "#CCCCCC", fg: "#000000" },
    AA: { bg: "#CCCCCC", fg: "#000000" },
    AA18: { bg: "#CFB317", fg: "#000000" },
    DNP: { bg: "#EE0000", fg: "#FFFFFF" },
  };

  // Mirrors the app's rule: labels go dark when the swatch is light.
  function keyLabelColor(hex) {
    var withWhite = contrastRatio("#FFFFFF", hex);
    return withWhite < 4.0 ? "#000000" : "#FFFFFF";
  }

  function readGrid() {
    var columns = [],
      rows = [],
      hidden = groupsHidden(),
      maps = currentGroupMaps();

    document
      .querySelectorAll(
        ".es-contrast-grid__foreground-key .es-contrast-grid__foreground-key-cell"
      )
      .forEach(function (th) {
        var swatch = th.querySelector(".es-contrast-grid__key-swatch");
        if (!swatch) return;
        var labelEl = swatch.querySelector(
            ".es-contrast-grid__key-swatch-label-text"
          ),
          hexEl = swatch.querySelector(".es-contrast-grid__key-swatch-label-hex"),
          hex =
            swatch.getAttribute("data-hex") ||
            rgbStringToHex(getComputedStyle(swatch).backgroundColor);
        columns.push({
          hex: normalizeHex(hex) || "#000000",
          label: labelEl ? labelEl.textContent.trim() : "",
          hexLabel: hexEl ? hexEl.textContent.trim() : "",
          group: hidden ? null : groupOf(maps.fg.map, swatch),
        });
      });

    document
      .querySelectorAll(".es-contrast-grid__content .es-contrast-grid__content-row")
      .forEach(function (tr) {
        if (tr.id === "es-contrast-grid__content-row-template") return;
        var keySwatch = tr.querySelector(
          ".es-contrast-grid__background-key-cell .es-contrast-grid__key-swatch"
        );
        if (!keySwatch) return;

        var labelEl = keySwatch.querySelector(
            ".es-contrast-grid__key-swatch-label-text"
          ),
          hexEl = keySwatch.querySelector(
            ".es-contrast-grid__key-swatch-label-hex"
          ),
          bgHex =
            keySwatch.getAttribute("data-hex") ||
            rgbStringToHex(getComputedStyle(keySwatch).backgroundColor);

        var cells = [];
        tr.querySelectorAll(".es-contrast-grid__content-cell").forEach(
          function (td) {
            var swatch = td.querySelector(".es-contrast-grid__swatch");
            if (!swatch) {
              cells.push({ kind: "spacer" });
              return;
            }
            if (
              swatch.style.display === "none" ||
              getComputedStyle(swatch).display === "none"
            ) {
              cells.push({ kind: "hidden" });
              return;
            }
            var cs = getComputedStyle(swatch),
              pillEl = swatch.querySelector(
                ".es-contrast-grid__accessibility-label"
              ),
              ratioEl = swatch.querySelector(".es-contrast-grid__contrast-ratio");
            cells.push({
              kind: "swatch",
              bg: rgbStringToHex(cs.backgroundColor),
              fg: rgbStringToHex(cs.color),
              pill: pillEl ? pillEl.textContent.trim() : "",
              ratio: ratioEl ? ratioEl.textContent.trim() : "",
            });
          }
        );

        rows.push({
          hex: normalizeHex(bgHex) || "#FFFFFF",
          label: labelEl ? labelEl.textContent.trim() : "",
          hexLabel: hexEl ? hexEl.textContent.trim() : "",
          group: hidden ? null : groupOf(maps.bg.map, keySwatch),
          cells: cells,
        });
      });

    return { columns: columns, rows: rows };
  }

  function buildSvg(grid) {
    var cols = grid.columns,
      rows = grid.rows,
      cw = SVG.colW,
      rh = SVG.rowH,
      hw = SVG.headerW,
      hh = SVG.headerH,
      g = SVG.gap,
      bw = SVG.bandW,
      bh = SVG.bandH,
      out = [];

    var colGroups = cols.map(function (c) {
        return c.group || null;
      }),
      rowGroupList = rows.map(function (r) {
        return r.group || null;
      }),
      colStarts = colGroups.map(function (grp, i) {
        return !!grp && (i === 0 || grp !== colGroups[i - 1]);
      }),
      rowStarts = rowGroupList.map(function (grp, i) {
        return !!grp && (i === 0 || grp !== rowGroupList[i - 1]);
      });

    // Lay the bands out first so every later coordinate can be read off
    // these offsets instead of being recomputed.
    var colX = [],
      x = hw;
    cols.forEach(function (c, i) {
      if (colStarts[i]) x += bw;
      colX.push(x);
      x += cw;
    });
    var width = x;

    var rowY = [],
      y = hh;
    rows.forEach(function (r, i) {
      if (rowStarts[i]) y += bh;
      rowY.push(y);
      y += rh;
    });
    var height = y;

    out.push(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
        width +
        '" height="' +
        height +
        '" viewBox="0 0 ' +
        width +
        " " +
        height +
        '">'
    );
    out.push("<title>Contrast Grid</title>");
    out.push(
      '<rect x="0" y="0" width="' +
        width +
        '" height="' +
        height +
        '" fill="#FFFFFF"/>'
    );

    // Corner cell
    out.push('<g id="corner">');
    out.push(
      '<text x="' +
        (hw - 10) +
        '" y="24" text-anchor="end" font-family="' +
        SVG.font +
        '" font-size="12" font-weight="700" fill="#555555">Text &#8594;</text>'
    );
    out.push(
      '<text x="10" y="' +
        (hh - 14) +
        '" font-family="' +
        SVG.font +
        '" font-size="12" font-weight="700" fill="#555555">Background &#8595;</text>'
    );
    out.push("</g>");

    // Column headers
    out.push('<g id="column-keys">');
    cols.forEach(function (col, i) {
      var cx = colX[i],
        labelFill = keyLabelColor(col.hex),
        needsBorder = contrastRatio("#FFFFFF", col.hex) === 1;

      out.push(
        '<rect x="' +
          (cx + g) +
          '" y="' +
          g +
          '" width="' +
          (cw - g * 2) +
          '" height="' +
          (hh - g * 2) +
          '" fill="' +
          col.hex +
          '"' +
          (needsBorder ? ' stroke="#DDDDDD" stroke-width="1"' : "") +
          "/>"
      );
      out.push(
        '<text x="' +
          (cx + 10) +
          '" y="' +
          (col.hexLabel ? 24 : 30) +
          '" font-family="' +
          SVG.font +
          '" font-size="12" font-weight="700" fill="' +
          labelFill +
          '">' +
          escapeXml(col.label) +
          "</text>"
      );
      if (col.hexLabel) {
        out.push(
          '<text x="' +
            (cx + 10) +
            '" y="40" font-family="' +
            SVG.font +
            '" font-size="11" fill="' +
            labelFill +
            '" opacity="0.8">' +
            escapeXml(col.hexLabel) +
            "</text>"
        );
      }
    });
    out.push("</g>");

    // Rows
    rows.forEach(function (row, rIdx) {
      var ry = rowY[rIdx],
        labelFill = keyLabelColor(row.hex),
        needsBorder = contrastRatio("#FFFFFF", row.hex) === 1;

      out.push('<g id="row-' + (rIdx + 1) + '">');
      out.push(
        '<rect x="' +
          g +
          '" y="' +
          (ry + g) +
          '" width="' +
          (hw - g * 2) +
          '" height="' +
          (rh - g * 2) +
          '" fill="' +
          row.hex +
          '"' +
          (needsBorder ? ' stroke="#DDDDDD" stroke-width="1"' : "") +
          "/>"
      );
      out.push(
        '<text x="12" y="' +
          (ry + (row.hexLabel ? rh / 2 - 2 : rh / 2 + 4)) +
          '" font-family="' +
          SVG.font +
          '" font-size="13" font-weight="700" fill="' +
          labelFill +
          '">' +
          escapeXml(row.label) +
          "</text>"
      );
      if (row.hexLabel) {
        out.push(
          '<text x="12" y="' +
            (ry + rh / 2 + 15) +
            '" font-family="' +
            SVG.font +
            '" font-size="11" fill="' +
            labelFill +
            '" opacity="0.8">' +
            escapeXml(row.hexLabel) +
            "</text>"
        );
      }

      row.cells.forEach(function (cell, cIdx) {
        var cx = colX[cIdx];
        if (typeof cx === "undefined") return;

        if (cell.kind === "hidden") return;

        if (cell.kind === "spacer") {
          // Same-color pairing: the app draws a plain tile.
          out.push(
            '<rect x="' +
              (cx + g) +
              '" y="' +
              (ry + g) +
              '" width="' +
              (cw - g * 2) +
              '" height="' +
              (rh - g * 2) +
              '" fill="#FFFFFF" stroke="#EEEEEE" stroke-width="1"/>'
          );
          return;
        }

        var bg = cell.bg || "#FFFFFF",
          fg = cell.fg || "#000000",
          cellBorder = contrastRatio("#FFFFFF", bg) === 1;

        out.push(
          '<rect x="' +
            (cx + g) +
            '" y="' +
            (ry + g) +
            '" width="' +
            (cw - g * 2) +
            '" height="' +
            (rh - g * 2) +
            '" fill="' +
            bg +
            '"' +
            (cellBorder ? ' stroke="#DDDDDD" stroke-width="1"' : "") +
            "/>"
        );
        out.push(
          '<text x="' +
            (cx + 12) +
            '" y="' +
            (ry + 26) +
            '" font-family="' +
            SVG.font +
            '" font-size="14" fill="' +
            fg +
            '">Text</text>'
        );

        if (cell.pill) {
          var pill = PILL_STYLES[cell.pill] || PILL_STYLES.AAA,
            pillX = cx + 12,
            pillY = ry + rh - 30,
            pillW = 38,
            pillH = 18;
          out.push(
            '<rect x="' +
              pillX +
              '" y="' +
              pillY +
              '" width="' +
              pillW +
              '" height="' +
              pillH +
              '" rx="4" fill="' +
              pill.bg +
              '"/>'
          );
          out.push(
            '<text x="' +
              (pillX + pillW / 2) +
              '" y="' +
              (pillY + 13) +
              '" text-anchor="middle" font-family="' +
              SVG.font +
              '" font-size="11" font-weight="700" fill="' +
              pill.fg +
              '">' +
              escapeXml(cell.pill) +
              "</text>"
          );
        }

        if (cell.ratio) {
          out.push(
            '<text x="' +
              (cx + 58) +
              '" y="' +
              (ry + rh - 17) +
              '" font-family="' +
              SVG.font +
              '" font-size="12" fill="' +
              fg +
              '">' +
              escapeXml(cell.ratio) +
              "</text>"
          );
        }
      });

      out.push("</g>");
    });

    // Bands last, so they sit above the tiles rather than being painted over.
    out.push('<g id="group-bands">');
    rows.forEach(function (row, i) {
      if (!rowStarts[i]) return;
      var by = rowY[i] - bh;
      out.push(
        '<rect x="0" y="' +
          by +
          '" width="' +
          width +
          '" height="' +
          bh +
          '" fill="#FFFFFF"/>'
      );
      out.push(
        '<text x="12" y="' +
          (by + bh / 2 + 4) +
          '" font-family="' +
          SVG.font +
          '" font-size="9" font-weight="900" letter-spacing="1.1" fill="#000000">' +
          escapeXml(row.group.toUpperCase()) +
          "</text>"
      );
    });
    cols.forEach(function (col, i) {
      if (!colStarts[i]) return;
      var bx = colX[i] - bw;
      out.push(
        '<rect x="' +
          bx +
          '" y="0" width="' +
          bw +
          '" height="' +
          height +
          '" fill="#FFFFFF"/>'
      );
      // Rotated to read bottom-to-top, the usual direction for a spine label.
      out.push(
        '<text transform="translate(' +
          (bx + bw / 2 + 4) +
          "," +
          height / 2 +
          ') rotate(-90)" text-anchor="middle" font-family="' +
          SVG.font +
          '" font-size="9" font-weight="900" letter-spacing="1.1" fill="#000000">' +
          escapeXml(col.group.toUpperCase()) +
          "</text>"
      );
    });
    out.push("</g>");

    out.push("</svg>");
    return out.join("\n");
  }

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */

  function setStatus(msg, isError) {
    var el = document.getElementById("escg-addons__status");
    if (!el) return;
    el.textContent = msg || "";
    el.className =
      "escg-addons__status" + (isError ? " escg-addons__status--error" : "");
  }

  function handleCsvFile(file) {
    var reader = new FileReader();

    reader.onerror = function () {
      setStatus("Could not read that file.", true);
    };

    reader.onload = function (e) {
      var rows;
      try {
        rows = parseCsv(String(e.target.result));
      } catch (err) {
        setStatus("Could not parse that file as CSV.", true);
        return;
      }

      if (!rows.length || rows.length < 2) {
        setStatus("That file has no data rows.", true);
        return;
      }

      var cols = detectColumns(rows);
      if (!cols) {
        setStatus(
          "No hex column found. Columns seen: " + rows[0].join(", "),
          true
        );
        return;
      }

      var result = buildColorLines(rows, cols);
      if (!result.count) {
        setStatus("No valid hex values found in that file.", true);
        return;
      }

      var textarea = document.getElementById("es-color-form__foreground-colors");
      textarea.value = result.lines.join("\n");

      // typeWatch listens on keydown; this makes the grid redraw.
      rememberGroups(true);
      if (window.jQuery) {
        window.jQuery(textarea).trigger("keydown");
      } else {
        textarea.dispatchEvent(new Event("keydown", { bubbles: true }));
      }

      var note =
        "Loaded " +
        result.count +
        " color" +
        (result.count === 1 ? "" : "s") +
        " from “" +
        cols.header[cols.hex] +
        "”" +
        (cols.name > -1 ? " and “" + cols.header[cols.name] + "”" : "") +
        ".";
      if (result.duplicates) {
        note += " Skipped " + result.duplicates + " duplicate hex.";
      }
      if (result.skipped) {
        note += " Skipped " + result.skipped + " row(s) with no valid hex.";
      }
      if (result.groups) {
        note += " Separated into " + result.groups + " groups.";
      }
      setStatus(note, false);
    };

    reader.readAsText(file);
  }

  function exportSvg() {
    var grid = readGrid();
    if (!grid.columns.length || !grid.rows.length) {
      setStatus("Nothing to export yet.", true);
      return;
    }
    var svg = buildSvg(grid);
    downloadBlob(
      svg,
      "contrast-grid-" + todayStamp() + ".svg",
      "image/svg+xml;charset=utf-8"
    );
    setStatus(
      "Exported " +
        grid.rows.length +
        " × " +
        grid.columns.length +
        " grid as SVG.",
      false
    );
  }

  function injectUi() {
    var ctas = document.querySelector(".es-web-tool__sidebar-ctas");
    if (!ctas) return;

    var wrap = document.createElement("div");
    wrap.className = "escg-addons";
    wrap.innerHTML =
      '<input type="file" id="escg-addons__csv-input" accept=".csv,text/csv" hidden>' +
      '<button type="button" class="es-button escg-addons__button" id="escg-addons__import-csv">Import CSV</button>' +
      '<button type="button" class="es-button escg-addons__button" id="escg-addons__export-svg">Download SVG</button>' +
      '<p class="escg-addons__status" id="escg-addons__status"></p>';

    ctas.insertBefore(wrap, ctas.firstChild);

    var fileInput = document.getElementById("escg-addons__csv-input");

    document
      .getElementById("escg-addons__import-csv")
      .addEventListener("click", function () {
        fileInput.click();
      });

    fileInput.addEventListener("change", function () {
      if (this.files && this.files[0]) {
        handleCsvFile(this.files[0]);
      }
      // Allow re-importing the same filename after an edit.
      this.value = "";
    });

    document
      .getElementById("escg-addons__export-svg")
      .addEventListener("click", exportSvg);

    // The app rebuilds the whole table on every change and fires this when
    // it is done, so the decoration is re-applied rather than being lost.
    if (window.jQuery) {
      var $doc = window.jQuery(document);
      $doc.on("escg.contrastGridUpdated", decorateGroups);
    }

    // Typing is the authoritative signal for what the groups are, so the
    // memory used to restore them after a sort is refreshed from it.
    ["es-color-form__foreground-colors", "es-color-form__background-colors"].forEach(
      function (id) {
        var el = document.getElementById(id);
        if (el)
          el.addEventListener("input", function () {
            rememberGroups(true);
          });
      }
    );

    injectHideGroupsControl();

    var spineTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(spineTimer);
      spineTimer = setTimeout(positionSpines, 120);
    });

    decorateGroups();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectUi);
  } else {
    injectUi();
  }

  // Exposed so the pure functions can be unit-tested outside a browser.
  // Harmless in the browser, where `module` is undefined.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      parseCsv: parseCsv,
      detectColumns: detectColumns,
      buildColorLines: buildColorLines,
      buildSvg: buildSvg,
      normalizeHex: normalizeHex,
      contrastRatio: contrastRatio,
    };
  }
})();
