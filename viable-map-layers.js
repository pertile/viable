/**
 * viable-map-layers.js
 *
 * Capas comunes para todos los mapas de Viable:
 *   - Fondos intercambiables: Mapa (OpenStreetMap) y Satélite (Esri World Imagery)
 *   - Planos georreferenciados por proyecto, leídos de archivos .pmtiles
 *   - Control de opacidad para el fondo y para los planos
 *
 * Uso:
 *   const layers = ViableMapLayers.setup(map);
 *   layers.setOverlays(overlays);   // array que devuelve la API (o [] para quitar)
 *
 * Requiere Leaflet y la librería pmtiles (global `pmtiles`).
 */
(function () {
  'use strict';

  const MAX_ZOOM = 21;
  const PREF_KEY = 'viable-map-base';
  const PLANOS_PANE = 'viablePlanos';
  const MIME_BY_TILE_TYPE = { 2: 'image/png', 3: 'image/jpeg', 4: 'image/webp', 5: 'image/avif' };

  const ESRI_IMAGERY = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const ESRI_LABELS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';

  /* ── Preferencia de fondo (por visitante) ─────────────────────── */
  function readPref() {
    try { return window.localStorage.getItem(PREF_KEY); } catch (e) { return null; }
  }
  function writePref(value) {
    try { window.localStorage.setItem(PREF_KEY, value); } catch (e) { /* sin almacenamiento */ }
  }

  /* ── Fondos ───────────────────────────────────────────────────── */
  function getConfig() {
    return window.ViableMapConfig || {};
  }

  /**
   * Imagen satelital de Esri que, donde no hay imagen a ese nivel (zonas rurales: a veces solo
   * hasta el 17), agranda la de un nivel menos en vez de mostrar "Map data not yet available".
   * Con blankTile=false Esri responde 404 en lugar del cartel, y ahí se prueba con el nivel anterior.
   */
  const EsriImageryLayer = L.TileLayer.extend({
    _missing: null,

    _knownMissing: function (z, x, y) {
      for (let k = 0; z - k >= 0 && k <= 8; k++) {
        if (this._missing.has((z - k) + '/' + (x >> k) + '/' + (y >> k))) return true;
      }
      return false;
    },

    createTile: function (coords, done) {
      if (!this._missing) this._missing = new Set();
      const size = this.getTileSize();
      const tile = document.createElement('div');
      tile.style.overflow = 'hidden';
      const img = document.createElement('img');
      img.alt = '';
      img.setAttribute('role', 'presentation');
      img.style.position = 'absolute';
      img.style.maxWidth = 'none';
      img.style.maxHeight = 'none';
      tile.appendChild(img);

      const layer = this;
      let d = 0;
      const attempt = function () {
        while (d < 6 && coords.z - d > 0 && layer._knownMissing(coords.z - d, coords.x >> d, coords.y >> d)) d++;
        const z = coords.z - d, x = coords.x >> d, y = coords.y >> d, scale = 1 << d;
        img.style.width = (size.x * scale) + 'px';
        img.style.height = (size.y * scale) + 'px';
        img.style.left = (-(coords.x - (x << d)) * size.x) + 'px';
        img.style.top = (-(coords.y - (y << d)) * size.y) + 'px';
        img.onload = function () { done(null, tile); };
        img.onerror = function () {
          layer._missing.add(z + '/' + x + '/' + y);
          if (d < 6 && z > 1) { d++; attempt(); } else { done(new Error('Sin imagen'), tile); }
        };
        img.src = L.Util.template(layer._url, L.extend({ z: z, x: x, y: y }, layer.options)) + '?blankTile=false';
      };
      attempt();
      return tile;
    }
  });

  /** Estilo de Mapbox Studio como teselas raster (Static Tiles API), sin mapbox-gl. */
  function createMapboxLayer(mb) {
    const url = 'https://api.mapbox.com/styles/v1/' + encodeURIComponent(mb.user) + '/' + encodeURIComponent(mb.style) +
      '/tiles/512/{z}/{x}/{y}' + (L.Browser.retina ? '@2x' : '') + '?access_token=' + encodeURIComponent(mb.token);
    return L.tileLayer(url, {
      tileSize: 512,
      zoomOffset: -1,
      maxZoom: MAX_ZOOM,
      attribution: '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a> ' +
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    });
  }

  function createBaseLayers() {
    const common = { maxZoom: MAX_ZOOM, maxNativeZoom: 19 };
    const layers = {};
    const mb = getConfig().mapbox;
    if (mb && mb.token && mb.user && mb.style) {
      layers[mb.label || 'Mapbox'] = createMapboxLayer(mb);
    }
    return Object.assign(layers, {
      'Mapa': L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', Object.assign({}, common, {
        attribution: '&copy; colaboradores de <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      })),
      'Satélite': L.layerGroup([
        new EsriImageryLayer(ESRI_IMAGERY, Object.assign({}, common, {
          maxNativeZoom: MAX_ZOOM, // pide el nivel real si existe; si no, agranda el anterior
          attribution: 'Imágenes &copy; Esri, Maxar, Earthstar Geographics y colaboradores'
        })),
        L.tileLayer(ESRI_LABELS, common)
      ])
    });
  }

  /* ── Planos desde PMTiles ─────────────────────────────────────── */
  const archives = new Map();
  function getArchive(url) {
    if (!archives.has(url)) archives.set(url, new pmtiles.PMTiles(url));
    return archives.get(url);
  }

  const PlanosLayer = L.GridLayer.extend({
    createTile: function (coords, done) {
      const tile = document.createElement('img');
      tile.alt = '';
      tile.setAttribute('role', 'presentation');

      const controller = new AbortController();
      tile._viableAbort = controller;
      const mime = MIME_BY_TILE_TYPE[this.options.tileType] || 'image/png';

      getArchive(this.options.url)
        .getZxy(coords.z, coords.x, coords.y, controller.signal)
        .then(function (resp) {
          if (!resp || !resp.data) {
            // No hay tesela en esa posición: dejarla vacía
            tile.style.visibility = 'hidden';
            done(null, tile);
            return;
          }
          const src = URL.createObjectURL(new Blob([resp.data], { type: mime }));
          tile.onload = function () { URL.revokeObjectURL(src); done(null, tile); };
          tile.onerror = function () { URL.revokeObjectURL(src); done(new Error('Tesela inválida'), tile); };
          tile.src = src;
        })
        .catch(function (err) {
          if (err && err.name === 'AbortError') return;
          done(err, tile);
        });

      return tile;
    },

    // Cancelar descargas de teselas que salen de pantalla
    _removeTile: function (key) {
      const t = this._tiles[key];
      if (t && t.el && t.el._viableAbort) t.el._viableAbort.abort();
      L.GridLayer.prototype._removeTile.call(this, key);
    }
  });

  function createPlanosLayer(overlay) {
    return new PlanosLayer({
      url: overlay.url,
      tileType: overlay.tile_type,
      pane: PLANOS_PANE,
      bounds: L.latLngBounds(overlay.bounds),
      minZoom: overlay.min_zoom,
      minNativeZoom: overlay.min_zoom,
      maxNativeZoom: overlay.max_zoom,
      maxZoom: MAX_ZOOM,
      opacity: typeof overlay.opacity === 'number' ? overlay.opacity : 0.6,
      attribution: overlay.attribution || ''
    });
  }

  /* ── Control de opacidad (fondo y planos) ─────────────────────── */
  function createSliderRow(title, ariaLabel, onChange) {
    const label = document.createElement('label');
    const text = document.createElement('span');
    text.textContent = title;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '5';
    input.setAttribute('aria-label', ariaLabel);
    const value = document.createElement('span');
    value.className = 'viable-planos-opacity-value';
    label.appendChild(text);
    label.appendChild(input);
    label.appendChild(value);

    input.addEventListener('input', function () {
      value.textContent = input.value + '%';
      onChange(input.value / 100);
    });

    return {
      el: label,
      setValue: function (v) {
        input.value = String(Math.round(v * 100));
        value.textContent = input.value + '%';
      }
    };
  }

  function createOpacityControl(onBaseChange, onPlanosChange) {
    const ctrl = L.control({ position: 'bottomright' });
    const baseRow = createSliderRow('Fondo', 'Opacidad del mapa de fondo', onBaseChange);
    const planosRow = createSliderRow('Planos', 'Opacidad de los planos', onPlanosChange);
    baseRow.setValue(1);
    planosRow.el.style.display = 'none';

    ctrl.onAdd = function () {
      const div = L.DomUtil.create('div', 'viable-planos-opacity');
      div.appendChild(baseRow.el);
      div.appendChild(planosRow.el);
      L.DomEvent.disableClickPropagation(div);
      L.DomEvent.disableScrollPropagation(div);
      return div;
    };
    ctrl.setBaseValue = baseRow.setValue;
    ctrl.setPlanosValue = planosRow.setValue;
    ctrl.showPlanos = function (show) { planosRow.el.style.display = show ? '' : 'none'; };
    return ctrl;
  }

  /** Aplica opacidad a un fondo (capa de teselas o grupo de capas, como Satélite + etiquetas). */
  function setBaseOpacity(layer, v) {
    if (typeof layer.setOpacity === 'function') {
      layer.setOpacity(v);
    } else if (typeof layer.eachLayer === 'function') {
      layer.eachLayer(function (l) { setBaseOpacity(l, v); });
    }
  }

  /* ── API pública ──────────────────────────────────────────────── */
  function setup(map, options) {
    options = options || {};

    if (!map.getPane(PLANOS_PANE)) {
      const pane = map.createPane(PLANOS_PANE);
      pane.style.zIndex = 250; // sobre los fondos (200), debajo de las líneas (400)
      pane.style.pointerEvents = 'none';
    }

    const bases = createBaseLayers();
    const pref = readPref();
    // Orden: elección del visitante > pedido del mapa (p. ej. planos → Satélite) > ajuste del sitio > Mapa
    const candidates = [pref, options.defaultBase, getConfig().defaultBase, 'Mapa'];
    const initial = candidates.find(function (name) { return name && bases[name]; });
    bases[initial].addTo(map);

    const control = L.control.layers(bases, {}, { position: 'topleft', collapsed: true }).addTo(map);
    map.on('baselayerchange', function (e) { writePref(e.name); });

    let planos = [];
    let userOpacity = null;
    let baseOpacity = 1;

    // Al atenuar el fondo, el mapa se aclara hacia blanco (no hacia el gris de Leaflet)
    // para que las líneas finas de los planos de obra se distingan mejor.
    function applyBaseOpacity() {
      Object.keys(bases).forEach(function (name) { setBaseOpacity(bases[name], baseOpacity); });
      map.getContainer().classList.toggle('viable-map-base-faded', baseOpacity < 1);
    }

    const opacityCtrl = createOpacityControl(function (v) {
      baseOpacity = v;
      applyBaseOpacity();
    }, function (v) {
      userOpacity = v;
      planos.forEach(function (l) { l.setOpacity(v); });
    });
    opacityCtrl.addTo(map);

    function refreshOpacityControl() {
      const zoom = map.getZoom();
      const visible = planos.filter(function (l) {
        return map.hasLayer(l) && zoom >= l.options.minZoom;
      });
      opacityCtrl.showPlanos(visible.length > 0);
      if (visible.length) {
        opacityCtrl.setPlanosValue(userOpacity !== null ? userOpacity : visible[0].options.opacity);
      }
    }

    map.on('zoomend overlayadd overlayremove', refreshOpacityControl);

    function setOverlays(overlays) {
      planos.forEach(function (l) {
        control.removeLayer(l);
        map.removeLayer(l);
      });
      planos = [];

      if (typeof pmtiles === 'undefined') {
        if (overlays && overlays.length) console.warn('Viable Map: no se cargó la librería pmtiles; se omiten los planos.');
        refreshOpacityControl();
        return;
      }

      (overlays || []).forEach(function (ov) {
        if (!ov || !ov.url || !ov.bounds) return;
        const layer = createPlanosLayer(ov);
        if (userOpacity !== null) layer.setOpacity(userOpacity);
        control.addOverlay(layer, 'Planos: ' + (ov.code || ov.name || ''));
        layer.addTo(map);
        planos.push(layer);
      });

      refreshOpacityControl();
    }

    return { control: control, setOverlays: setOverlays };
  }

  /* ── Estado de tramos (ejecutado / en ejecución / pendiente) ───── */
  const SEGMENT_LABELS = { done: 'Ejecutado', active: 'En ejecución', pending: 'Pendiente' };
  const SEGMENT_ACTIVE_COLOR = '#ff6d00';
  const SEGMENT_PENDING_COLOR = '#7f8c8d';

  /**
   * Códigos de obra cuyos tramos están en estados distintos. Solo esas obras se
   * dibujan por tramo; si todo está en el mismo estado, el mapa se ve como siempre.
   */
  function mixedSegmentCodes(features, fallbackCode) {
    const byCode = {};
    (features || []).forEach(function (f) {
      const p = f.properties || {};
      if (!p.segment) return;
      const code = p.code || fallbackCode || '';
      (byCode[code] = byCode[code] || new Set()).add(p.segment);
    });
    return new Set(Object.keys(byCode).filter(function (c) { return byCode[c].size > 1; }));
  }

  /** Estilo de la línea de un tramo (se mezcla sobre el estilo normal). */
  function segmentStyle(status, baseColor) {
    if (status === 'active') return { color: SEGMENT_ACTIVE_COLOR, weight: 6, opacity: 1, dashArray: null };
    if (status === 'pending') return { color: SEGMENT_PENDING_COLOR, weight: 3, opacity: 0.85, dashArray: '4 8' };
    return { color: baseColor };
  }

  function segmentLabel(status) {
    return SEGMENT_LABELS[status] || '';
  }

  /** Leyenda de estados de tramo. */
  function createSegmentLegend(baseColor, position) {
    const ctrl = L.control({ position: position || 'bottomleft' });
    ctrl.onAdd = function () {
      const div = L.DomUtil.create('div', 'viable-segment-legend');
      [['done', baseColor, ''], ['active', SEGMENT_ACTIVE_COLOR, ''], ['pending', SEGMENT_PENDING_COLOR, '4 4']].forEach(function (item) {
        const row = document.createElement('div');
        row.className = 'viable-segment-legend-row';
        row.innerHTML = '<svg width="26" height="10" aria-hidden="true"><line x1="1" y1="5" x2="25" y2="5" stroke="' + item[1] +
          '" stroke-width="' + (item[0] === 'active' ? 5 : 3) + '" stroke-dasharray="' + item[2] + '" stroke-linecap="round"/></svg>';
        const text = document.createElement('span');
        text.textContent = SEGMENT_LABELS[item[0]];
        row.appendChild(text);
        div.appendChild(row);
      });
      return div;
    };
    return ctrl;
  }

  /**
   * Opciones para L.map(): rotación configurada en el sitio (si leaflet-rotate está cargado).
   * El ajuste usa la convención de Mapbox (45 = noreste arriba); leaflet-rotate gira al revés.
   */
  function mapOptions(override) {
    // override: rotación de este mapa (data-bearing del contenedor); vacío = la del sitio
    const own = (override !== undefined && override !== null && override !== '') ? Number(override) : NaN;
    const bearing = (isNaN(own) ? Number(getConfig().bearing) : own) || 0;
    if (!bearing || !L.Map.prototype.setBearing) return {};
    return {
      rotate: true,
      bearing: (360 - (bearing % 360)) % 360,
      touchRotate: false,
      rotateControl: { closeOnZeroBearing: false }
    };
  }

  /** Lee el atributo data-overlays (JSON) de un contenedor */
  function parseOverlays(el) {
    try {
      const data = JSON.parse(el.dataset.overlays || '[]');
      return Array.isArray(data) ? data : [];
    } catch (e) {
      return [];
    }
  }

  window.ViableMapLayers = {
    setup: setup,
    mapOptions: mapOptions,
    parseOverlays: parseOverlays,
    mixedSegmentCodes: mixedSegmentCodes,
    segmentStyle: segmentStyle,
    segmentLabel: segmentLabel,
    createSegmentLegend: createSegmentLegend,
    MAX_ZOOM: MAX_ZOOM
  };
})();
