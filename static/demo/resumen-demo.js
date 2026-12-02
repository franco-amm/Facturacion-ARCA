(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fmtCuit = (cuit) =>
    /^\d{11}$/.test(cuit) ? `${cuit.slice(0, 2)}-${cuit.slice(2, 10)}-${cuit.slice(10)}` : cuit;
  const fmtFecha = (iso) => (iso ? String(iso).slice(0, 10).split("-").reverse().join("/") : "—");
  const pesos = new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const money = (n) => (n == null ? "—" : pesos.format(n));
  const pct = (uso) => (uso == null ? null : Math.round(uso * 100));
  const fmtPct = (uso) => (uso == null ? "—" : `${pct(uso)}%`);

  const ESTADOS = {
    requiere_accion: ["Requiere acción", "bad"],
    revisar: ["Revisar", "bad"],
    atencion: ["Atención", "warn"],
    al_dia: ["Al día", "ok"],
    sin_datos: ["Sin datos", "muted"],
  };
  const FILTROS = [
    ["todos", "Clientes", () => true],
    ["requiere_accion", "Requiere acción", (f) => f.estado === "requiere_accion",
      "Clientes sin acceso a ARCA: clave rechazada o vencida, segundo factor o sin delegación. No se sincronizan hasta que el Estudio lo resuelva, así que sus datos quedan congelados."],
    ["deuda", "Con deuda ARCA", (f) => f.deuda_arca > 0],
    ["comunicaciones", "Con comunicaciones", (f) => f.comunicaciones_sin_ver > 0,
      "Clientes con comunicaciones del Domicilio Fiscal Electrónico que todavía no se vieron."],
    ["uso_alto", () => `Utilización desde ${umbrales.atencion ?? "—"}%`, (f) => f.uso_alto,
      () => `Clientes cuya facturación del período de recategorización ya llegó al ${umbrales.atencion ?? "—"}% o más del tope anual de su categoría actual. Están cerca de tener que subir de categoría o de superar el tope.`],
    ["suben", "Suben de categoría", (f) => f.sube_categoria],
    ["sin_datos", "Sin datos", (f) => f.estado === "sin_datos"],
  ];

  let filas = [];
  let umbrales = {};   // los define el backend (umbral de «Atención» y de «Revisar», en %)
  let filtro = null;   // ninguno al entrar: el listado aparece al elegir un filtro o al buscar
  let busqueda = "";
  let detalle = null;   // CUIT abierto en la vista de detalle
  let datosDetalle = null;   // respuesta del detalle abierto (para el PDF)

  async function cargar() {
    const respuesta = await fetch("/api/demo/resumen/clientes");
    if (!respuesta.ok) throw new Error(`Error HTTP ${respuesta.status}`);
    const datos = await respuesta.json();
    filas = datos.clientes;
    umbrales = datos.umbrales || {};
    render();
  }

  // Orden por columna (clic en el encabezado: ascendente, otro clic descendente). Sin elegir, manda el estado.
  const ORDEN_ESTADO = { requiere_accion: 0, revisar: 1, atencion: 2, sin_datos: 3, al_dia: 4 };
  const CLAVE_ORDEN = {
    cliente: (f) => (f.nombre || f.cuit).toLowerCase(),
    categoria: (f) => f.categoria || null,
    uso: (f) => f.uso,
    deuda: (f) => f.deuda_arca,
    comunicaciones: (f) => f.comunicaciones_sin_ver,
    datos: (f) => f.sincronizado_el || null,
    estado: (f) => ORDEN_ESTADO[f.estado] ?? 9,
  };
  let orden = null;   // { campo, dir: 1 | -1 }

  function ordenar(lista) {
    if (!orden) return lista;
    const clave = CLAVE_ORDEN[orden.campo];
    return [...lista].sort((x, y) => {
      const a = clave(x), b = clave(y);
      if (a == null || b == null) return a == null && b == null ? 0 : a == null ? 1 : -1;   // sin dato, siempre al final
      const c = typeof a === "string" ? a.localeCompare(b, "es") : a - b;
      return c * orden.dir;
    });
  }

  function visibles() {
    const pasa = FILTROS.find(([id]) => id === (filtro || "todos"))[2];
    const q = busqueda.trim().toLowerCase();
    return ordenar(filas.filter((f) => pasa(f) && (!q || `${f.nombre} ${f.cuit}`.toLowerCase().includes(q))));
  }

  function pintarOrden() {
    document.querySelectorAll("#rsCabecera .rs-orden").forEach((boton) => {
      const activo = orden && orden.campo === boton.dataset.orden;
      boton.closest("th").setAttribute("aria-sort", activo ? (orden.dir > 0 ? "ascending" : "descending") : "none");
      boton.dataset.dir = activo ? (orden.dir > 0 ? "asc" : "desc") : "";
    });
  }

  $("rsCabecera").addEventListener("click", (event) => {
    const boton = event.target.closest(".rs-orden");
    if (!boton) return;
    const campo = boton.dataset.orden;
    orden = orden && orden.campo === campo ? { campo, dir: -orden.dir } : { campo, dir: 1 };
    pintarOrden();
    pag.reiniciar();
    render();
  });

  // Sin acceso a ARCA (requiere acción) las fechas de facturación y deuda quedan congeladas: van en rojo.
  const congelado = (f) => f.acceso && f.acceso.nivel === "accion";

  function notaAcceso(f) {
    if (!f.acceso) return f.sincronizacion_error ? '<span class="rs-acceso warn"><i></i>Falló el último intento</span>' : "";
    if (f.acceso.nivel === "accion") return `<span class="rs-acceso bad"><i></i>${esc(f.acceso.texto)}</span>`;
    if (f.acceso.nivel === "fallo") return '<span class="rs-acceso warn"><i></i>Falló el último intento</span>';
    return "";
  }

  function celdaSync(f) {
    const frio = congelado(f);
    const clase = frio ? "rs-congelada" : f.desactualizado ? "rs-viejo" : "";
    const ayuda = frio ? "Datos congelados: no se sincroniza hasta resolver el acceso a ARCA" : f.desactualizado ? "Más de 3 días sin sincronizar" : "Última sincronización de Mis Comprobantes";
    const fact = f.sincronizado_el
      ? `<span class="${clase}" title="${ayuda}">${esc(fmtFecha(f.sincronizado_el))}</span>`
      : "—";
    const deuda = f.deuda_consultada_el
      ? (frio ? `<span class="rs-congelada" title="${ayuda}">${esc(fmtFecha(f.deuda_consultada_el))}</span>` : esc(fmtFecha(f.deuda_consultada_el)))
      : "—";
    return `<span class="rs-fecha"><em>Facturación al</em> ${fact}</span>
      <span class="rs-fecha"><em>Deuda al</em> ${deuda}</span>
      <span class="rs-fecha"><em>Comunicaciones al</em> ${f.comunicaciones_consultadas_el ? esc(fmtFecha(f.comunicaciones_consultadas_el)) : "—"}</span>${notaAcceso(f)}`;
  }

  function celdaComunicaciones(f) {
    if (f.comunicaciones_sin_ver == null) return "—";
    if (!f.comunicaciones_sin_ver) return "0";
    const urg = f.comunicaciones_urgentes
      ? ` title="${f.comunicaciones_urgentes} urgente${f.comunicaciones_urgentes > 1 ? "s" : ""}"` : "";
    return `<span class="rs-com${f.comunicaciones_urgentes ? " urgente" : ""}"${urg}>${f.comunicaciones_sin_ver}</span>`;
  }

  const pag = Paginador.crear($("rsRows").closest("table"), { etiqueta: "Paginación de clientes", alCambiar: () => render() });

  function render() {
    $("rsFiltros").innerHTML = FILTROS.map(([id, label, pasa, ayuda]) =>
      `<button type="button" class="rs-filtro" data-filtro="${id}" aria-pressed="${id === filtro}"><strong>${filas.filter(pasa).length}</strong><span>${typeof label === "function" ? label() : label}</span>${ayuda ? `<span class="rs-info" aria-hidden="true">i<span class="rs-tip">${esc(typeof ayuda === "function" ? ayuda() : ayuda)}</span></span>` : ""}</button>`).join("");
    // Sin filtro ni búsqueda: panel de inicio con accesos a los filtros que piden atención, en lugar del listado.
    const inicio = !filtro && !busqueda.trim();
    $("rsInicio").hidden = !inicio;
    $("rsTabla").hidden = inicio;
    $("rsPie").hidden = inicio;
    if (inicio) {
      $("rsInicio").innerHTML = renderInicio();
      return;
    }
    const items = visibles();
    $("rsEmpty").hidden = items.length > 0;
    if (!items.length) {
      $("rsEmpty").innerHTML = filas.length
        ? "<strong>Sin resultados</strong><p>Ningún cliente coincide con el filtro.</p>"
        : "<strong>Sin clientes</strong><p>Agregá CUIT en Monotributo para verlos acá.</p>";
    }
    $("rsFooter").textContent = `${items.length} de ${filas.length} clientes`;
    $("rsRows").innerHTML = pag.cortar(items).map((f) => {
      const [label, tono] = ESTADOS[f.estado] || [f.estado, "muted"];
      const p = pct(f.uso);
      const barra = p == null ? "—"
        : `<div class="mt-bar ${f.uso_nivel || ""}"><i style="width:${Math.min(p, 100)}%"></i></div><span class="mt-pct">${fmtPct(f.uso)}</span>`;
      const proy = f.sube_categoria ? `<span class="mt-trend" aria-hidden="true">→</span><span class="mt-cat diff" title="Subiría con el límite proyectado">${esc(f.categoria_proyectada)}</span>` : "";
      return `<tr>
        <td><span class="recipient-name" data-persona="${esc(f.cuit)}">${esc(f.nombre || fmtCuit(f.cuit))}</span>${f.nombre ? `<span class="recipient-doc">${esc(fmtCuit(f.cuit))}</span>` : ""}</td>
        <td>${f.categoria ? `<span class="mt-cat">${esc(f.categoria)}</span>` : "—"}${proy}</td>
        <td class="mt-use">${barra}</td>
        <td class="amount-cell">${money(f.deuda_arca)}</td>
        <td class="amount-cell">${celdaComunicaciones(f)}</td>
        <td>${celdaSync(f)}</td>
        <td><span class="mt-state ${tono}"${f.motivo ? ` title="${esc(f.motivo)}"` : ""}>${esc(label)}</span></td>
        <td class="mt-actions"><button class="button button-quiet" type="button" data-detalle="${esc(f.cuit)}" >Detalles</button></td>
      </tr>`;
    }).join("");
  }

  function renderInicio() {
    const atencion = FILTROS.filter(([id]) => ["requiere_accion", "deuda", "uso_alto", "suben", "sin_datos"].includes(id)).map(([id, label, pasa]) => {
      const n = filas.filter(pasa).length;
      return `<button type="button" data-filtro="${id}"${n ? "" : " disabled"}>${esc(typeof label === "function" ? label() : label)} <b class="${n ? "" : "cero"}">${n}</b></button>`;
    }).join("");
    return `<div class="rs-inicio-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h18l-7 8.5V19l-4 2v-8.5z"/></svg></div>
      <h3>Elegí un filtro para ver los clientes</h3>
      <p>Hacé clic en una de las tarjetas de arriba o buscá un cliente por nombre o CUIT.</p>
      <div class="rs-inicio-atajos"><span class="rs-inicio-lbl">Requieren atención</span>${atencion}</div>`;
  }

  function elegirFiltro(event) {
    const boton = event.target.closest("[data-filtro]");
    if (!boton || boton.disabled || event.target.closest(".rs-info")) return;   // el ícono de ayuda no cambia el filtro
    // Un clic en el filtro ya elegido lo quita y vuelve al panel de inicio.
    filtro = filtro === boton.dataset.filtro && !busqueda.trim() ? null : boton.dataset.filtro;
    pag.reiniciar();
    render();
  }
  $("rsFiltros").addEventListener("click", elegirFiltro);
  $("rsInicio").addEventListener("click", elegirFiltro);
  $("rsBuscar").addEventListener("input", (event) => { busqueda = event.target.value; pag.reiniciar(); render(); });
  $("rsRows").addEventListener("click", (event) => {
    const boton = event.target.closest("[data-detalle]");
    if (boton) abrirDetalle(boton.dataset.detalle);
  });
  $("rsDetalle").addEventListener("click", (event) => {
    if (event.target.closest("[data-volver]")) cerrarDetalle();
    if (event.target.closest("[data-exportar]")) exportarPdf();
  });

  // Exporta el detalle con el diálogo de impresión del navegador («Guardar como PDF»).
  // El título de la página pasa a ser el nombre sugerido del archivo.
  function exportarPdf() {
    const c = (datosDetalle && datosDetalle.cliente) || {};
    const hoy = new Date().toISOString().slice(0, 10);
    const tituloPrevio = document.title;
    document.title = `Resumen ${c.nombre || ""} ${c.cuit || ""} ${hoy}`.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim();
    document.body.classList.add("rs-imprimir");
    globo.hidden = true;
    const fin = () => {
      document.body.classList.remove("rs-imprimir");
      document.title = tituloPrevio;
      window.removeEventListener("afterprint", fin);
    };
    window.addEventListener("afterprint", fin);
    window.print();
  }

  // ---- Vista de detalle -------------------------------------------------
  const mesCorto = (ym) => ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"][Number(ym.slice(5, 7)) - 1];
  const compacto = (n) => new Intl.NumberFormat("es-AR", { notation: "compact", maximumFractionDigits: 1 }).format(n);

  async function abrirDetalle(cuit) {
    detalle = cuit;
    $("rsLista").hidden = true;
    const panel = $("rsDetalle");
    panel.hidden = false;
    panel.innerHTML = '<p class="rs-cargando">Cargando…</p>';
    window.scrollTo(0, 0);
    try {
      const respuesta = await fetch(`/api/demo/resumen/clientes/${encodeURIComponent(cuit)}`);
      if (!respuesta.ok) throw new Error(`Error HTTP ${respuesta.status}`);
      const datos = await respuesta.json();
      if (detalle === cuit) { datosDetalle = datos; panel.innerHTML = renderDetalle(datos); }
    } catch (error) {
      panel.innerHTML = `<button class="button button-quiet" type="button" data-volver>← Volver</button><div class="table-state"><strong>No se pudo cargar el detalle</strong><p>${esc(error.message)}</p></div>`;
    }
  }

  function cerrarDetalle() {
    detalle = null;
    datosDetalle = null;
    $("rsDetalle").hidden = true;
    $("rsLista").hidden = false;
    cargar().catch(() => {});
  }

  // ---- Gráficos (HTML + SVG, con tooltip al pasar el mouse) ---------------
  const NUM = (n, d = 1) => n.toLocaleString("es-AR", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtM = (n, d = 1) => (Math.abs(n) >= 1e6 ? `${NUM(n / 1e6, d)} M` : Math.abs(n) >= 1e3 ? `${Math.round(n / 1e3)} mil` : String(Math.round(n)));
  const tip = (...lineas) => esc(lineas.join("|"));   // «título|línea|línea»

  // Escala con 4 marcas (3 tramos) que cubre [min, max]
  function escala(min, max) {
    const base = [1, 2, 2.5, 5];
    let rango = Math.max(max - min, max * 0.1, 1);
    let e = Math.pow(10, Math.floor(Math.log10(rango / 3)));
    for (let k = 0; k < 40; k++) {
      for (const m of base) {
        const paso = m * e, lo = Math.floor(min / paso) * paso;
        if (lo + 3 * paso >= max) return { lo, hi: lo + 3 * paso, marcas: [0, 1, 2, 3].map((i) => lo + i * paso) };
      }
      e *= 10;
    }
    return { lo: 0, hi: max, marcas: [0, max / 3, (2 * max) / 3, max] };
  }
  const pos = (v, esc_) => (1 - (v - esc_.lo) / (esc_.hi - esc_.lo)) * 100;   // % desde arriba

  function ejeY(esc_, alto) {
    const marcas = esc_.marcas.map((v) => `<span style="top:${pos(v, esc_)}%">${fmtM(v)}</span>`).join("");
    return `<div class="rs-yaxis" style="height:${alto}px">${marcas}</div>`;
  }
  function rejilla(esc_) {
    return esc_.marcas.map((v, i) => `<i class="rs-gl ${i === 0 ? "rs-gl-base" : ""}" style="top:${pos(v, esc_)}%"></i>`).join("");
  }
  const xMeses = (meses) => `<div class="rs-xaxis">${meses.map((m) => `<span>${mesCorto(m.mes)}</span>`).join("")}</div>`;

  function graficoVentas(v) {
    const meses = v.meses;
    if (!meses.length) return '<p class="mt-sub">Sin facturación por mes sincronizada.</p>';
    const vals = meses.map((m) => m.facturacion);
    const lim = v.limite_mensual;
    const todos = lim ? vals.concat([lim]) : vals;
    const sc = escala(Math.max(0, Math.min(...todos) * 0.8), Math.max(...todos));
    const n = meses.length, x = (i) => ((i + 0.5) / n) * 100;
    const puntos = vals.map((val, i) => `${x(i)},${pos(val, sc)}`);
    const linea = "M" + puntos.join(" L");
    const area = `${linea} L${x(n - 1)},100 L${x(0)},100 Z`;
    const columnas = meses.map((m, i) => {
      const sobre = lim != null && m.facturacion > lim;
      const color = sobre ? "#C2570C" : "#0E7C66";
      const detalle = lim != null ? `${sobre ? "Sobre" : "Bajo"} el límite promedio (${money(lim)})` : "";
      return `<div class="rs-col rs-col-linea" style="left:${(i / n) * 100}%;width:${100 / n}%" data-tip="${tip(mesLargoCorto(m.mes), `Ventas: ${money(m.facturacion)}`, detalle)}">
        <b class="rs-punto2 ${sobre ? "rs-sobre" : ""}" style="top:${pos(m.facturacion, sc)}%;--c:${color}"></b>
        ${n <= 12 ? `<em class="rs-valor" style="top:${pos(m.facturacion, sc)}%">${fmtM(m.facturacion, 2)}</em>` : ""}</div>`;
    }).join("");
    const limite = lim != null ? `<div class="rs-limite2" style="top:${pos(lim, sc)}%"></div>
      <div class="rs-limite-tag" style="top:${pos(lim, sc)}%">Tu límite prom. mensual <span>${money(lim)}</span></div>` : "";
    return `<div class="rs-chart">${ejeY(sc, 240)}<div class="rs-plotwrap"><div class="rs-plot" style="height:240px">${rejilla(sc)}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Ventas mensuales"><path d="${area}" class="rs-area"/><path d="${linea}" class="rs-linea2"/></svg>
      ${limite}${columnas}</div>${xMeses(meses)}</div></div>`;
  }

  function mesLargoCorto(ym) {
    const largos = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
    return `${largos[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  }

  function graficoCompras(v) {
    if (!v.tiene_compras) return '<p class="mt-sub">Este cliente no tiene compras sincronizadas de Mis Comprobantes.</p>';
    const meses = v.meses;
    if (!meses.length) return '<p class="mt-sub">Sin datos por mes.</p>';
    const max = Math.max(...meses.map((m) => Math.max(m.facturacion, m.compras || 0)), 1);
    const sc = escala(0, max), n = meses.length;
    const barras = meses.map((m, i) => {
      const r = m.facturacion > 0 && m.compras != null ? m.compras / m.facturacion : null;
      const h = (val) => Math.max(0, ((val - sc.lo) / (sc.hi - sc.lo)) * 100);
      return `<div class="rs-col rs-col-barras" style="left:${(i / n) * 100}%;width:${100 / n}%" data-tip="${tip(mesLargoCorto(m.mes), `Ventas: ${money(m.facturacion)}`, `Compras: ${money(m.compras)}`, r != null ? `Compras / ventas: ${Math.round(r * 100)}%` : "")}">
        <i class="rs-bv" style="height:${h(m.facturacion)}%"></i><i class="rs-bc" style="height:${h(m.compras || 0)}%"></i></div>`;
    }).join("");
    const chips = meses.map((m) => {
      const r = m.facturacion > 0 && m.compras != null ? m.compras / m.facturacion : null;
      const clase = r == null ? "" : r > 1 ? "rs-chip-rojo" : r >= 0.4 ? "rs-chip-ambar" : "rs-chip-verde";
      return `<span class="rs-chip ${clase}">${r == null ? "—" : Math.round(r * 100) + "%"}</span>`;
    }).join("");
    return `<div class="rs-chart">${ejeY(sc, 220)}<div class="rs-plotwrap"><div class="rs-plot" style="height:220px">${rejilla(sc)}${barras}</div>
      ${xMeses(meses)}<p class="rs-sub-eje">% compras sobre ventas</p><div class="rs-chips">${chips}</div></div></div>
      <div class="rs-leyenda"><i class="rs-b-ventas"></i>Ventas <i class="rs-b-compras"></i>Compras</div>`;
  }

  function graficoCategorias(r) {
    const cats = r.categorias;
    if (!cats.length) return '<p class="mt-sub">Sin escala vigente cargada.</p>';
    const val = (c) => c.limite_mensual_proyectado || c.limite_mensual;
    const max = Math.max(...cats.map(val), r.promedio_mensual || 0);
    const sc = escala(0, max), n = cats.length;
    const barras = cats.map((c) => {
      const h = ((val(c) - sc.lo) / (sc.hi - sc.lo)) * 100;
      const fondo = c.es_proyectada ? "#3341B8" : c.es_actual ? "#1F8A70" : "#C9D2DE";
      const marca = [c.es_actual ? "categoría actual" : "", c.es_proyectada ? "categoría proyectada" : ""].filter(Boolean).join(" · ");
      return `<div class="rs-cat-col" data-tip="${tip(`Categoría ${c.categoria}${marca ? " · " + marca : ""}`, `Límite mensual proyectado: ${money(val(c))}`, `Límite mensual vigente: ${money(c.limite_mensual)}`, `Tope anual proyectado: ${money(c.tope_anual_proyectado)}`)}">
        <span class="rs-cat-val">${fmtM(val(c), 2)}</span><i style="height:${h}%;background:${fondo}"></i></div>`;
    }).join("");
    const nombres = cats.map((c) => `<span class="${c.es_actual || c.es_proyectada ? "rs-cat-fuerte" : ""}">${esc(c.categoria)}</span>`).join("");
    const alt = (r.promedio_mensual - sc.lo) / (sc.hi - sc.lo) * 100;
    const prom = r.promedio_mensual != null ? `<div class="rs-prom" style="bottom:${alt}%"></div>` : "";
    return `<div class="rs-chart">${ejeY(sc, 260)}<div class="rs-plotwrap"><div class="rs-plot rs-plot-cats" style="height:260px">${rejilla(sc)}<div class="rs-cats" style="--n:${n}">${barras}</div>${prom}</div>
      <div class="rs-xaxis rs-xaxis-cats">${nombres}</div></div></div>
      <div class="rs-leyenda"><i style="background:#1F8A70"></i>Categoría actual <i style="background:#3341B8"></i>Categoría proyectada <i style="background:#C9D2DE"></i>Otras ${r.promedio_mensual != null ? `<i class="rs-l-prom"></i>Tu promedio mensual de ventas ${money(r.promedio_mensual)}` : ""}</div>`;
  }

  // Tooltip inmediato (sin el retraso del title nativo)
  const globo = document.createElement("div");
  globo.className = "rs-globo";
  globo.hidden = true;
  document.body.appendChild(globo);
  function mostrarGlobo(el, evento) {
    const lineas = (el.getAttribute("data-tip") || "").split("|").filter(Boolean);
    if (!lineas.length) return;
    globo.innerHTML = `<strong>${lineas[0].charAt(0).toUpperCase() + lineas[0].slice(1)}</strong>${lineas.slice(1).map((l) => `<span>${l}</span>`).join("")}`;
    globo.hidden = false;
    const w = globo.offsetWidth, h = globo.offsetHeight;
    let x = evento.clientX + 14, y = evento.clientY - h - 12;
    if (x + w > window.innerWidth - 8) x = evento.clientX - w - 14;
    if (y < 8) y = evento.clientY + 18;
    globo.style.left = `${Math.max(8, x)}px`;
    globo.style.top = `${y}px`;
  }
  $("rsDetalle").addEventListener("mousemove", (event) => {
    const el = event.target.closest("[data-tip]");
    if (el) mostrarGlobo(el, event); else globo.hidden = true;
  });
  $("rsDetalle").addEventListener("mouseleave", () => { globo.hidden = true; });

  function rangoMeses(meses) {
    if (!meses.length) return "";
    const corto = (ym) => `${mesLargoCorto(ym)}`;
    return `${corto(meses[0].mes)} – ${corto(meses[meses.length - 1].mes)} · ${meses.length} ${meses.length === 1 ? "mes" : "meses"}`;
  }

  const AVISO_ACCESO = {
    clave_incorrecta: ["ARCA rechazó la clave fiscal de este cliente", "No se reintenta para no bloquear la clave en ARCA.", "Cambiar clave en Configuraciones"],
    clave_vencida: ["ARCA pide cambiar la clave fiscal de este cliente", "Hay que cambiarla en ARCA y cargar la nueva; no se reintenta hasta entonces.", "Cambiar clave en Configuraciones"],
    segundo_factor: ["ARCA pide un segundo factor para ingresar", "La sincronización automática no puede resolverlo; no se reintenta.", "Ver en Configuraciones"],
    sin_delegacion: ["El representante no ve este CUIT en ARCA", "Revisá en ARCA la delegación de Mis Comprobantes y CCMA a su representante.", "Ver en Configuraciones"],
  };

  // Detalle de un cliente sin acceso a ARCA: qué pasó, desde cuándo las cifras están congeladas y dónde se arregla.
  function avisoAcceso(e, deuda) {
    if (!e.acceso || e.acceso.nivel !== "accion") return "";
    const [titulo, extra, boton] = AVISO_ACCESO[e.acceso.motivo] || AVISO_ACCESO.clave_incorrecta;
    const desde = e.sincronizado_el || deuda.consultada_el;
    const cuando = desde
      ? `Desde el ${esc(fmtFecha(desde))} no se sincronizan Mis Comprobantes ni CCMA: las cifras de abajo son de esa fecha y no se actualizan.`
      : "Todavía no hay datos de Mis Comprobantes ni CCMA de este cliente.";
    return `<div class="rs-alerta" role="alert"><span class="rs-alerta-ic" aria-hidden="true">!</span>
      <div><h4>${esc(titulo)}</h4><p>${cuando} ${esc(extra)}</p></div>
      <a class="button button-primary" href="#configuraciones">${esc(boton)}</a></div>`;
  }

  const etiquetaAl = (e, texto, fecha) =>
    e.acceso && e.acceso.nivel === "accion" && fecha ? `<span class="rs-al">${texto} ${esc(fmtFecha(fecha))}</span>` : "";

  // ---- Ficha del cliente (padrón completo) en la cabecera: chips --------------
  const ICONO = {
    lugar: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/></svg>',
    paga: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>',
    exento: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg>',
  };
  const REGIMEN = { monotributista: "Monotributista", regimen_general: "Régimen General", sin_impuestos_nacionales: "Sin impuestos nacionales" };
  // «COSQUIN» → «Cosquin» (el padrón manda todo en mayúsculas y sin tildes)
  const titulo = (t) => String(t || "").toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  const mesAnio = (p) => (p && p.length >= 6 ? `${p.slice(4, 6)}/${p.slice(0, 4)}` : "");

  function chipComponente(nombre, comp) {
    if (!comp) return "";
    const tono = comp.estado === "AC" ? "paga" : comp.estado === "EX" ? "exento" : "";
    const texto = comp.estado === "AC" ? "paga" : comp.estado_texto || comp.estado;
    const alta = mesAnio(comp.periodo);
    return `<span class="rs-fchip ${tono}" title="${esc(`${nombre}: ${comp.estado_texto || comp.estado}${alta ? ` desde ${alta}` : ""} (padrón de ARCA)`)}">${ICONO[tono] || ""}${esc(nombre)} · ${esc(texto)}</span>`;
  }

  function fichaCabecera(f) {
    if (!f || !f.padron) return '<p class="rs-ficha-vacia">Sin ficha del padrón todavía: se completa con la próxima consulta («Actualizar padrón» en Monotributo).</p>';
    const p = f.padron;
    const lugar = [titulo(p.municipio || p.localidad), titulo(p.provincia)].filter(Boolean).join(", ");
    const chips = [
      lugar ? `<span class="rs-fchip" title="${esc(`Domicilio fiscal${p.barrio ? ` · barrio ${titulo(p.barrio)}` : ""}`)}">${ICONO.lugar}${esc(lugar)}</span>` : "",
      p.regimen ? `<span class="rs-fchip">${esc(REGIMEN[p.regimen] || p.regimen)}</span>` : "",
      p.categoria && p.categoria_desde ? `<span class="rs-fchip">Categoría ${esc(p.categoria)} desde ${esc(mesAnio(p.categoria_desde))}</span>` : "",
      chipComponente("IIBB Córdoba", p.iibb_cordoba),
      chipComponente("Municipal", p.municipal_cordoba),
    ].join("");
    return `<div class="rs-ficha">${chips}</div>`;
  }

  function renderDetalle(d) {
    const c = d.cliente, u = d.utilizacion, e = d.estado, r = d.recategorizacion, deuda = d.deuda;
    const [estadoTxt, tono] = ESTADOS[e.estado] || [e.estado, "muted"];
    const p = pct(u.uso);
    const barra = p == null ? '<p class="mt-sub">Sin facturación sincronizada.</p>'
      : `<div class="mt-bar rs-bar-grande ${u.uso_nivel || ""}"><i style="width:${Math.min(p, 100)}%"></i></div>`;
    const mantiene = r.categoria_proyectada == null ? "Sin datos suficientes" : r.sube_categoria ? `Subiría a ${r.categoria_proyectada}` : r.categoria_proyectada === r.categoria ? "Se mantiene" : `Bajaría a ${r.categoria_proyectada}`;
    const totVentas = d.ventas.meses.reduce((a, m) => a + (m.facturacion || 0), 0);
    const totCompras = d.ventas.meses.reduce((a, m) => a + (m.compras || 0), 0);
    const lim = d.ventas.limite_mensual, prom = d.ventas.promedio_mensual;
    const diferencia = lim != null && prom != null ? prom - lim : null;
    const porcDif = diferencia != null && lim ? (diferencia / lim) * 100 : 0;
    const sobreLimite = diferencia != null && diferencia > 0;
    const textoLimite = diferencia == null ? "" : sobreLimite ? `Tu promedio supera el límite en ${NUM(porcDif, 1)}%` : "Tu promedio está dentro del límite";
    const imp = r.impuesto_integrado_proyectado;
    const catProy = r.categoria_proyectada || r.categoria;   // límite y tope proyectados son de esta categoría
    // Aumento contra lo que paga hoy (impuesto vigente de su categoría actual), en pesos y en %.
    const difImp = imp && imp.hoy ? imp.proyectado - imp.hoy : null;
    const aumentoImp = difImp == null ? ""
      : `<span class="rs-imp-dif ${difImp > 0 ? "sube" : ""}" title="Hoy paga ${money(imp.hoy)} por mes (categoría ${esc(r.categoria || "")} vigente)">${difImp >= 0 ? "+" : "−"} ${money(Math.abs(difImp))} (${difImp >= 0 ? "+" : "−"}${NUM(Math.abs(difImp / imp.hoy) * 100, 1)}%) vs. hoy</span>`;
    // Cuota mensual proyectada: total de los componentes que paga (CCMA o padrón) con el desglose en el tooltip.
    const cuo = r.cuota_proyectada;
    const lineaCuota = (() => {
      if (!cuo) return "";
      const pagos = cuo.componentes.filter((x) => x.paga);
      const noPaga = cuo.componentes.filter((x) => !x.paga).map((x) => x.nombre);
      const t = cuo.total;
      // Si cambia de categoría se compara con la actual ya proyectada (el IPC lo paga igual); si la mantiene, con hoy.
      const cambia = cuo.categoria !== cuo.categoria_actual;
      const refFila = (x) => (cambia ? x.proyectado_actual : x.hoy);
      const refTotal = cambia ? t.proyectado_actual : t.hoy;
      const refTitulo = cambia ? `Cat. ${esc(cuo.categoria_actual)} proyectada` : `Hoy (cat. ${esc(cuo.categoria_actual)})`;
      // Tooltip propio (el «title» nativo no aparece en Safari ni en pantallas táctiles).
      const fila = (n, h, p, cls = "") => `<span class="${cls}">${n}</span><span class="${cls}">${h}</span><span class="${cls}">${p}</span>`;
      const notas = [
        noPaga.length ? `No paga: ${esc(noPaga.join(", "))}` : "",
        cuo.fuente === "ccma" ? `Componentes según CCMA${cuo.periodo_ccma ? ` (${esc(cuo.periodo_ccma.slice(5, 7))}/${esc(cuo.periodo_ccma.slice(0, 4))})` : ""}` : "",
        pagos.some((x) => x.supuesto) ? "* supuesto: sin dato de CCMA" : "",
        ...cuo.avisos.map((a) => `<span class="rs-cuota-tip-aviso">⚠ ${esc(a)}</span>`),
      ].filter(Boolean).map((n) => `<span class="rs-cuota-tip-nota">${n}</span>`).join("");
      const tip = `<span class="rs-cuota-tip" role="tooltip"><strong>Cuota mensual · cat. ${esc(cuo.categoria)} (${cuo.actividad === "bienes" ? "venta de bienes" : "servicios"})</strong>
        <span class="rs-cuota-tip-grid">${fila("", refTitulo, cambia ? `Cat. ${esc(cuo.categoria)} proyectada` : "Proyectado", "rs-cuota-tip-cab")}
        ${pagos.map((x) => fila(esc(x.nombre) + (x.supuesto ? " *" : ""), refFila(x) != null ? money(refFila(x)) : "—", x.proyectado != null ? money(x.proyectado) : "sin tabla")).join("")}
        ${fila("Total", money(refTotal), money(t.proyectado), "rs-cuota-tip-total")}</span>${notas}</span>`;
      const dif = refTotal ? Math.round((t.proyectado - refTotal) * 100) / 100 : null;
      const pct = dif == null ? null : (dif / refTotal) * 100;
      const contra = cambia ? `vs. ${esc(cuo.categoria_actual)} proyectada` : "vs. hoy";
      const aumento = dif == null ? ""
        : `<span class="rs-imp-dif ${dif > 0 ? "sube" : ""}">${dif >= 0 ? "+" : "−"} ${money(Math.abs(dif))} (${dif >= 0 ? "+" : "−"}${NUM(Math.abs(pct), 1)}%) ${contra}</span>`;
      return `<div class="rs-cuota" tabindex="0"><dt>Total Impuesto · proyectado <span class="rs-cuota-info">ⓘ</span>${cuo.avisos.length ? ' <span class="rs-cuota-aviso">⚠</span>' : ""} <span class="mt-sub">(cat. ${esc(cuo.categoria)} · mensual)</span></dt><dd>${money(t.proyectado)}${aumento}</dd>${tip}</div>`;
    })();
    const lineaImp = `<div><dt>Impuesto Integrado · proyectado${imp ? ` <span class="mt-sub" title="Impuesto integrado mensual de la categoría ${esc(imp.categoria)} (${esc(imp.actividad === "bienes" ? "venta de bienes" : "servicios")}), proyectado con el mismo IPC que los topes. Vigente: ${money(imp.actual)}">(cat. ${esc(imp.categoria)} · mensual)</span>` : ""}</dt><dd>${imp ? money(imp.proyectado) : "—"}${aumentoImp}</dd></div>`;   // sin desglose (sin escala proyectada)
    // Mensaje para el cliente: cuánto más puede facturar y cuánto más paga (las dos categorías ya proyectadas).
    const bloqueMensaje = (() => {
      const m = r.mensaje;
      if (!m) return "";
      const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
      const mesAct = m.actualizacion ? MESES[Number(String(m.actualizacion).slice(5, 7)) - 1] : "";
      const signo = (v) => `${v < 0 ? "–" : "+"} ${money(Math.abs(v))}`;
      const ICONO_M = {
        sube: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
        baja: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12l7 7 7-7"/></svg>',
        moneda: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M9 11h6"/></svg>',
      };
      const lado = (cls, icono, titulo, valor, l1, l2) =>
        `<div class="rs-bal-lado ${cls}"><span class="rs-bal-tit">${icono}${titulo}</span><strong>${valor}</strong><span>${l1}</span><span>${l2}</span></div>`;
      const fact = m.facturacion, cuo = m.cuota;
      let izq, der, frase;
      if (m.tipo === "baja") {
        izq = lado("rs-bal-bueno", ICONO_M.baja, "Ahorrás", signo(cuo.mensual), "por mes de cuota", `${signo(cuo.anual)} al año`);
        der = lado("", ICONO_M.baja, "Tu límite baja", signo(fact.mensual), "por mes de facturación", `${signo(fact.anual)} al año`);
        frase = `Con la categoría <strong>${esc(m.categoria)}</strong> tu cuota baja <strong>${money(Math.abs(cuo.mensual))} por mes</strong>. Tu nuevo límite es de ${money(m.limite_mensual)} por mes.`;
      } else {
        izq = lado("rs-bal-bueno", ICONO_M.sube, "Ganás margen", signo(fact.mensual), "por mes de facturación", `${signo(fact.anual)} al año`);
        der = lado("", ICONO_M.moneda, "Pagás", signo(cuo.mensual), "por mes de cuota", `${signo(cuo.anual)} al año`);
        frase = m.tipo === "mantiene"
          ? `Mantenés la categoría <strong>${esc(m.categoria)}</strong>. Con la actualización${mesAct ? ` de ${mesAct}` : ""} podrás facturar <strong>${signo(fact.mensual)} por mes</strong> por un costo incremental de <strong>${signo(cuo.mensual)}</strong>.`
          : `Con la nueva categoría podrás facturar <strong>${signo(fact.mensual)} por mes</strong> por un costo incremental de <strong>${signo(cuo.mensual)}</strong>.`;
      }
      // En el PDF no hay globo: el desglose de la cuota va escrito debajo del mensaje.
      const cp = r.cuota_proyectada;
      const desglose = !cp ? "" : `<div class="rs-bal-desglose rs-solo-impresion"><strong>Cuota mensual · cat. ${esc(cp.categoria)} (${cp.actividad === "bienes" ? "venta de bienes" : "servicios"})</strong>
        <div class="rs-bal-grid">${(() => {
          const cambia = cp.categoria !== cp.categoria_actual;
          const ref = (x) => (cambia ? x.proyectado_actual : x.hoy);
          return `<span></span><span>${cambia ? `Cat. ${esc(cp.categoria_actual)} proyectada` : `Hoy (cat. ${esc(cp.categoria_actual)})`}</span><span>${cambia ? `Cat. ${esc(cp.categoria)} proyectada` : "Proyectado"}</span>
        ${cp.componentes.filter((x) => x.paga).map((x) => `<span>${esc(x.nombre)}${x.supuesto ? " *" : ""}</span><span>${ref(x) != null ? money(ref(x)) : "—"}</span><span>${x.proyectado != null ? money(x.proyectado) : "sin tabla"}</span>`).join("")}
        <b>Total</b><b>${money(cambia ? cp.total.proyectado_actual : cp.total.hoy)}</b><b>${money(cp.total.proyectado)}</b>`;
        })()}</div>
        ${cp.componentes.some((x) => x.paga && x.supuesto) ? '<span class="rs-bal-nota">* supuesto: sin dato de CCMA</span>' : ""}</div>`;
      return `<div class="rs-balanza">${izq}${der}</div><p class="rs-bal-frase">${frase}</p>${desglose}`;
    })();
    const ipc = r.ipc ? `IPC ${r.ipc.variacion_pct.toLocaleString("es-AR")}%${r.ipc.estimativo ? " est." : ""}` : "";
    const saldos = deuda.saldos.length
      ? `<table class="rs-mini"><thead><tr><th>Período</th><th class="amount-cell">ARCA</th><th class="amount-cell">Ingresos Brutos</th><th class="amount-cell">Municipalidad</th><th class="amount-cell rs-total">Saldo acumulado</th><th>Estado</th></tr></thead><tbody>${deuda.saldos.map((s) => `<tr><td>${esc(String(s.periodo).slice(5, 7))}/${esc(String(s.periodo).slice(0, 4))}</td>${["saldo_arca", "saldo_iibb", "saldo_municipal"].map((k) => `<td class="amount-cell">${money(s[k])}</td>`).join("")}<td class="amount-cell rs-total"><strong>${money(s.saldo_acumulado)}</strong></td><td>${esc(s.estado === "a_vencer" ? "a vencer" : s.estado)}</td></tr>`).join("")}</tbody></table><p class="rs-nota">Ingresos Brutos y Municipalidad según ARCA (Monotributo Unificado).</p>` : "";
    return `
      <div class="rs-volver"><button class="button button-secondary" type="button" data-exportar>Exportar PDF</button><button class="button button-quiet" type="button" data-volver>← Volver al listado</button></div>
      <p class="rs-solo-impresion">Fiscaldesk · Resumen por CUIT · generado el ${esc(new Date().toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }))}</p>
      <header class="rs-cab">
        <div><h2 data-persona="${esc(c.cuit)}">${esc(c.nombre || fmtCuit(c.cuit))}</h2><p>${esc(fmtCuit(c.cuit))}${c.actividad ? ` · ${esc(c.actividad)}` : ""}${d.ficha && d.ficha.padron_consultado_el ? ` · <span class="rs-cab-al">padrón al ${esc(fmtFecha(d.ficha.padron_consultado_el))}</span>` : ""}</p>${fichaCabecera(d.ficha)}</div>
        <div class="rs-cab-estado">
          ${c.categoria ? `<span class="rs-cab-letra">${esc(c.categoria)}</span>` : ""}
          <div>
            <span class="rs-cab-etiqueta">${c.categoria ? `Categoría ${esc(c.categoria)}` : "Sin categoría"}${c.actividad ? ` · ${esc(c.actividad)}` : ""}</span>
            <span class="mt-state rs-cab-pill ${tono}">${esc(estadoTxt)}</span>
            ${e.motivo ? `<span class="rs-cab-motivo">${esc(e.motivo)}</span>` : ""}
          </div>
        </div>
      </header>
      ${avisoAcceso(e, deuda)}
      <div class="rs-tarjetas">
        <article class="rs-tarjeta"><h3>Utilización del límite</h3><strong class="rs-grande">${fmtPct(u.uso)}</strong>${barra}
          ${u.facturacion_periodo != null ? `<p>Facturado ${money(u.facturacion_periodo)} de ${money(u.tope)}</p>` : `<p class="mt-sub">Tope de la categoría: ${money(u.tope)}</p>`}
          <p class="mt-sub">${u.margen != null ? (u.margen >= 0 ? `Podés facturar sin pasarte ${money(u.margen)}` : `Superás el tope por ${money(-u.margen)}`) : "—"}${u.origen_facturacion ? ` · ${esc(u.origen_facturacion)}` : ""}</p>${etiquetaAl(e, "Datos al", e.sincronizado_el)}</article>
        <article class="rs-tarjeta"><h3>Deuda ARCA</h3><strong class="rs-grande">${money(deuda.monto)}</strong>
          <p class="mt-sub">${deuda.monto == null ? "Sin consultar CCMA" : `${deuda.periodos_deudores ?? 0} período(s) deudor(es) · consultada ${esc(fmtFecha(deuda.consultada_el))}`}</p>${etiquetaAl(e, "Consultada el", deuda.consultada_el)}</article>
        <article class="rs-tarjeta"><h3>Categoría proyectada</h3><strong class="rs-grande">${esc(r.categoria_proyectada || "—")}</strong>
          <p>${esc(mantiene)}</p><p class="mt-sub">Recategorización de ${esc(r.recategorizacion || "—")} ${ipc ? "· " + esc(ipc) : ""}</p>${etiquetaAl(e, "Con datos al", e.sincronizado_el)}</article>
      </div>
      <section class="rs-seccion">
        <header class="rs-seccion-cab"><h3>Detalle de ventas del período</h3><span>${esc(rangoMeses(d.ventas.meses))}</span></header>
        <div class="rs-fila">
          <article class="rs-panel rs-panel-grande">
            <div class="rs-panel-cab"><h4>Ventas por mes vs. límite de la categoría</h4><span class="${sobreLimite ? "rs-aviso" : ""}">${esc(textoLimite)}</span></div>
            <div class="rs-leyenda"><i class="rs-l-linea"></i>Ventas del mes <i class="rs-l-sobre"></i>Sobre el límite promedio <i class="rs-l-bajo"></i>Bajo el límite promedio <i class="rs-l-limite"></i>Tu límite promedio mensual</div>
            ${graficoVentas(d.ventas)}
          </article>
          <article class="rs-panel">
            <h4>Actividad del período</h4>
            <div class="rs-kv"><span>Ventas</span><strong>${d.ventas.meses.length ? money(totVentas) : "—"}</strong></div>
            ${d.ventas.tiene_compras ? `<div class="rs-kv"><span>Compras</span><strong>${money(totCompras)}</strong></div>
            <div class="rs-kv rs-kv-neto"><span>Neto</span><strong>${money(totVentas - totCompras)}</strong></div>` : '<p class="mt-sub">Sin compras sincronizadas.</p>'}
            <div class="rs-caja">
              <div class="rs-kv"><span>Tu promedio mensual de ventas</span><strong>${money(d.ventas.promedio_mensual)}</strong></div>
              <div class="rs-kv"><span>Tu límite promedio mensual</span><strong>${money(d.ventas.limite_mensual)}</strong></div>
              ${diferencia != null ? `<div class="rs-kv rs-kv-borde"><span>Diferencia</span><em class="rs-pill ${diferencia > 0 ? "rs-pill-ambar" : "rs-pill-verde"}">${diferencia > 0 ? "+" : "−"} ${money(Math.abs(diferencia))} · ${NUM(Math.abs(porcDif), 1)}% ${diferencia > 0 ? "sobre" : "bajo"} el límite</em></div>` : ""}
            </div>
          </article>
        </div>
      </section>
      <section class="rs-seccion">
        <header class="rs-seccion-cab"><h3>Ventas vs. compras</h3><span>Relación compras / ventas por mes</span></header>
        <article class="rs-panel rs-panel-ancho">${graficoCompras(d.ventas)}</article>
      </section>
      <section class="rs-seccion rs-seccion-proy">
        <header class="rs-seccion-cab"><h3>Proyección de recategorización</h3><span>${ipc ? esc(ipc) + " · " : ""}límites estimados a ${esc(r.recategorizacion || "la próxima recategorización")}</span></header>
        <div class="rs-fila">
          <article class="rs-panel rs-panel-grande">
            <div class="rs-panel-cab"><h4>Tu promedio mensual de ventas vs. límite mensual por categoría</h4></div>
            <p class="mt-sub">Barras: tope mensual proyectado de cada categoría. Línea: promedio mensual de ventas del período.</p>
            ${graficoCategorias(r)}
          </article>
          <article class="rs-panel">
            <h4>Categoría proyectada</h4>
            <div class="rs-proy"><strong>${esc(r.categoria_proyectada || "—")}</strong><span class="${r.sube_categoria ? "rs-aviso" : r.categoria_proyectada == null ? "rs-apagado" : ""}">${esc(mantiene)}</span></div>
            ${bloqueMensaje}
            <div class="rs-caja">
              <div class="rs-kv"><span>Tu promedio mensual de ventas · actual</span><strong>${money(r.promedio_mensual)}</strong></div>
              <div class="rs-kv"><span>Tu límite promedio mensual · actual</span><strong>${money(r.limite_actual)}</strong></div>
              <div class="rs-kv"><span>Tope anual · actual</span><strong>${money(r.tope_anual)}</strong></div>
            </div>
            <dl class="rs-lista">
              <div><dt>Meses del período</dt><dd>${d.ventas.meses_promedio ?? "—"}</dd></div>
              <div><dt>Límite promedio · proyectado${catProy ? ` <span class="mt-sub">(cat. ${esc(catProy)})</span>` : ""}</dt><dd>${money(r.limite_proyectado)}</dd></div>
              <div><dt>Tope anual · proyectado${catProy ? ` <span class="mt-sub">(cat. ${esc(catProy)})</span>` : ""}</dt><dd>${money(r.tope_anual_proyectado)}</dd></div>
              ${lineaCuota || lineaImp}
            </dl>
          </article>
        </div>
      </section>
      ${saldos ? `<section class="rs-seccion"><h3>Deuda por período (CCMA)</h3>${saldos}</section>` : ""}`;
  }

  function route() {
    const on = location.hash === "#resumen";
    $("resumen").hidden = !on;
    if (on && detalle) return;
    if (on) {
      cargar().catch((error) => {
        $("rsEmpty").hidden = false;
        $("rsEmpty").innerHTML = `<strong>No se pudo cargar el resumen</strong><p>${esc(error.message)}</p>`;
      });
    }
  }
  window.addEventListener("hashchange", route);
  route();
})();
