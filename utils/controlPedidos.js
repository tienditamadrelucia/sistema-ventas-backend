import { fallo, comprobarAcceso } from "./controlCaja.js";

// =============================================
// RESPONSABLE DE LA OPERACIÓN
// =============================================

export function responsablePedido(req, sede) {

  comprobarAcceso(req, sede);

  const usuario = req.usuarioCaja;

  return {
    usuarioId: usuario._id,
    usuario: usuario.usuario,
    nombre: usuario.nombre?.trim() || usuario.usuario
  };

}

// =============================================
// VALIDAR IDENTIFICADORES
// =============================================

export function validarIdPedido(id) {

  if (!/^[a-fA-F0-9]{24}$/.test(String(id || ""))) {

    throw fallo(
      400,
      "Identificador de pedido o artículo inválido."
    );

  }

  return id;

}

// =============================================
// VALIDAR CANTIDADES
// =============================================

export function cantidadPedido(
  valor,
  permitirCero = false
) {

  if (
    typeof valor !== "number" &&
    typeof valor !== "string"
  ) {
    throw fallo(400, "Cantidad inválida.");
  }

  if (
    typeof valor === "string" &&
    !/^\d+([.,]\d{1,6})?$/.test(valor.trim())
  ) {
    throw fallo(400, "Cantidad inválida.");
  }

  const cantidad = Number(
    String(valor).trim().replace(",", ".")
  );

  if (
    !Number.isFinite(cantidad) ||
    cantidad < 0 ||
    (!permitirCero && cantidad === 0) ||
    !Number.isSafeInteger(
      Math.round(cantidad * 1000000)
    ) ||
    cantidad !== redondearCantidad(cantidad)
  ) {

    throw fallo(
      400,
      "Revise la cantidad ingresada."
    );

  }

  return cantidad;

}

// =============================================
// REDONDEAR CANTIDADES
// =============================================

export function redondearCantidad(valor) {

  return Math.round(
    valor * 1000000
  ) / 1000000;

}

// =============================================
// FECHA Y HORA DE VENEZUELA
// =============================================

export function fechaHoraVenezuela(fecha, hora) {

  if (
    typeof fecha !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(fecha) ||
    typeof hora !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(hora)
  ) {

    throw fallo(
      400,
      "Debe indicar una fecha y hora válidas."
    );

  }

  const calendario = new Date(
    `${fecha}T00:00:00.000Z`
  );

  if (
    !Number.isFinite(calendario.getTime()) ||
    calendario.toISOString().slice(0, 10) !== fecha
  ) {

    throw fallo(
      400,
      "La fecha indicada no es válida."
    );

  }

  const resultado = new Date(
    `${fecha}T${hora}:00-04:00`
  );

  if (!Number.isFinite(resultado.getTime())) {

    throw fallo(
      400,
      "La fecha y hora no son válidas."
    );

  }

  return resultado;

}

// =============================================
// MOSTRAR FECHA Y HORA DE VENEZUELA
// =============================================

export function mostrarFechaPedido(fecha) {

  if (!fecha) return "";

  const valor = new Date(fecha);

  if (!Number.isFinite(valor.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("es-VE", {

    timeZone: "America/Caracas",

    day: "2-digit",
    month: "2-digit",
    year: "numeric",

    hour: "2-digit",
    minute: "2-digit",

    hour12: true

  }).format(valor);

}

// =============================================
// BUSCAR ARTÍCULO DEL PEDIDO
// =============================================

export function buscarArticuloPedido(
  pedido,
  articuloId
) {

  validarIdPedido(articuloId);

  const articulo = pedido.articulos.id(
    articuloId
  );

  if (!articulo) {

    throw fallo(
      404,
      "El artículo no pertenece a este pedido."
    );

  }

  return articulo;

}

// =============================================
// VALIDAR CONTROL DE CANTIDADES
// =============================================

export function validarCantidadesArticulo(
  articulo
) {

  const solicitada = cantidadPedido(
    articulo.cantidad
  );

  const preparada = cantidadPedido(
    articulo.cantidadPreparada,
    true
  );

  const enviada = cantidadPedido(
    articulo.cantidadEnviada,
    true
  );

  const recibida = cantidadPedido(
    articulo.cantidadRecibida,
    true
  );

  const entregada = cantidadPedido(
    articulo.cantidadEntregada,
    true
  );

  if (
    preparada > solicitada ||
    enviada > preparada ||
    recibida > enviada ||
    entregada > recibida
  ) {

    throw fallo(
      409,
      `Las cantidades de ${articulo.descripcion} ` +
      "presentan una inconsistencia."
    );

  }

}

// =============================================
// CALCULAR CANTIDADES PENDIENTES
// =============================================

export function pendientesArticulo(articulo) {

  validarCantidadesArticulo(articulo);

  return {

    porPreparar: redondearCantidad(
      articulo.cantidad -
      articulo.cantidadPreparada
    ),

    porEnviar: redondearCantidad(
      articulo.cantidadPreparada -
      articulo.cantidadEnviada
    ),

    porRecibir: redondearCantidad(
      articulo.cantidadEnviada -
      articulo.cantidadRecibida
    ),

    porEntregar: redondearCantidad(
      articulo.cantidadRecibida -
      articulo.cantidadEntregada
    ),

    pendienteCliente: redondearCantidad(
      articulo.cantidad -
      articulo.cantidadEntregada
    )

  };

}

// =============================================
// CALCULAR ESTADO DEL PEDIDO
// =============================================

export function calcularEstadoPedido(pedido) {

  if (pedido.estado === "CANCELADO") {
    return "CANCELADO";
  }

  const articulos = pedido.articulos || [];

  if (!articulos.length) {

    throw fallo(
      409,
      "El pedido no contiene artículos."
    );

  }

  for (const articulo of articulos) {
    validarCantidadesArticulo(articulo);
  }

  if (!pedido.fechaEnvioMonasterio) {
    return "SIN_ENVIAR";
  }

  if (!pedido.fechaRecepcionMonasterio) {
    return "ENVIADO_MONASTERIO";
  }

  const todos = campo =>
    articulos.every(
      a => a[campo] === a.cantidad
    );

  const alguno = campo =>
    articulos.some(
      a => a[campo] > 0
    );

  if (todos("cantidadEntregada")) {
    return "ENTREGADO";
  }

  if (alguno("cantidadEntregada")) {
    return "ENTREGADO_PARCIALMENTE";
  }

  if (todos("cantidadRecibida")) {
    return "RECIBIDO_COMPLETAMENTE";
  }

  if (alguno("cantidadRecibida")) {
    return "RECIBIDO_PARCIALMENTE";
  }

  if (todos("cantidadEnviada")) {
    return "ENVIADO_COMPLETAMENTE";
  }

  if (alguno("cantidadEnviada")) {
    return "ENVIADO_PARCIALMENTE";
  }

  if (todos("cantidadPreparada")) {
    return "LISTO";
  }

  if (
    pedido.fechaInicioElaboracion ||
    alguno("cantidadPreparada")
  ) {
    return "EN_ELABORACION";
  }

  return "RECIBIDO_MONASTERIO";

}

// =============================================
// REGISTRAR HISTORIAL
// =============================================

export function registrarHistorialPedido(
  pedido,
  {
    accion,
    sede,
    responsable,
    estadoAnterior = "",
    estadoNuevo = "",
    observaciones = "",
    cambios = null
  }
) {

  pedido.historial.push({

    accion,
    fecha: new Date(),
    sede,
    responsable,
    estadoAnterior,
    estadoNuevo,
    observaciones,
    cambios

  });

}

// =============================================
// SEMÁFORO DE ENTREGA
// =============================================

export function semaforoPedido(
  pedido,
  ahora = new Date()
) {

  if (
    ["ENTREGADO", "CANCELADO"].includes(
      pedido.estado
    )
  ) {

    return {
      nivel: "FINALIZADO",
      color: "#9CA3AF",
      mensaje: "Pedido finalizado",
      minutosRestantes: null
    };

  }

  const entrega = new Date(
    pedido.fechaEntrega
  );

  if (!Number.isFinite(entrega.getTime())) {

    throw fallo(
      409,
      "El pedido no tiene una fecha de entrega válida."
    );

  }

  const minutos =
    (entrega.getTime() - ahora.getTime()) /
    60000;

  const minutosRestantes = Math.ceil(minutos);

  if (minutos <= 0) {

    return {
      nivel: "VENCIDO",
      color: "#DC2626",
      mensaje: "Entrega vencida o inmediata",
      minutosRestantes
    };

  }

  if (minutos < 180) {

    return {
      nivel: "URGENTE",
      color: "#F97316",
      mensaje: "Entrega en menos de 3 horas",
      minutosRestantes
    };

  }

  if (minutos <= 1440) {

    return {
      nivel: "PROXIMO",
      color: "#EAB308",
      mensaje: "Entrega dentro de las próximas 24 horas",
      minutosRestantes
    };

  }

  return {
    nivel: "A_TIEMPO",
    color: "#16A34A",
    mensaje: "Pedido a tiempo",
    minutosRestantes
  };

}