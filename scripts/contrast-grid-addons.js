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

    var lines = entries.map(function (e) {
      var label = e.name;
      // Disambiguate repeated names using the group column, if there is one.
      if (label && nameCounts[label] > 1 && e.group) {
        label = e.group + " " + label;
      }
      return label ? e.hex + ", " + label : e.hex;
    });

    return {
      lines: lines,
      count: lines.length,
      skipped: skipped,
      duplicates: duplicates,
    };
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
      rows = [];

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
      width = hw + cols.length * cw,
      height = hh + rows.length * rh,
      out = [];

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
      var x = hw + i * cw,
        labelFill = keyLabelColor(col.hex),
        needsBorder = contrastRatio("#FFFFFF", col.hex) === 1;

      out.push(
        '<rect x="' +
          (x + g) +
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
          (x + 10) +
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
            (x + 10) +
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
      var y = hh + rIdx * rh,
        labelFill = keyLabelColor(row.hex),
        needsBorder = contrastRatio("#FFFFFF", row.hex) === 1;

      out.push('<g id="row-' + (rIdx + 1) + '">');
      out.push(
        '<rect x="' +
          g +
          '" y="' +
          (y + g) +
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
          (y + (row.hexLabel ? rh / 2 - 2 : rh / 2 + 4)) +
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
            (y + rh / 2 + 15) +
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
        var x = hw + cIdx * cw;

        if (cell.kind === "hidden") return;

        if (cell.kind === "spacer") {
          // Same-color pairing: the app draws a plain tile.
          out.push(
            '<rect x="' +
              (x + g) +
              '" y="' +
              (y + g) +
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
            (x + g) +
            '" y="' +
            (y + g) +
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
            (x + 12) +
            '" y="' +
            (y + 26) +
            '" font-family="' +
            SVG.font +
            '" font-size="14" fill="' +
            fg +
            '">Text</text>'
        );

        if (cell.pill) {
          var pill = PILL_STYLES[cell.pill] || PILL_STYLES.AAA,
            pillX = x + 12,
            pillY = y + rh - 30,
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
              (x + 58) +
              '" y="' +
              (y + rh - 17) +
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
