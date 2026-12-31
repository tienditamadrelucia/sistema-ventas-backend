import mongoose from "mongoose";
import {createHash} from "node:crypto";
import {
  buscarDuplicidadEntradaPedido,
  advertirDuplicidadEntradaPedido,
  autorizarDuplicidadEntradaPedido
} from "../utils/duplicidadEntradasPedidos.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import Producto from "../models/Producto.js";
import {
  saldoInventario
} from "../utils/saldoInventario.js";
import {
  fallo,
  comprobarAcceso
} from "../utils/controlCaja.js";

import {
  comprobarDiaHuevos
} from "../utils/periodoHuevos.js";

import {
  siguienteReferenciaDocumento
} from "../utils/operacionDocumentoInventario.js";
import Vendidos from "../models/dbVendidos.js";

import {
  ConfiguracionHuevos
} from "../models/Huevos.js";

const TIPOS = ["ENTRADA", "SALIDA"];
const SEDES = ["TIENDITA", "MONASTERIO"];

const MOTIVOS = {
  ENTRADA: [
    "PRODUCCIÓN DEL MONASTERIO",
    "DONACIONES",
    "REPOSICIÓN",
    "AJUSTE"
  ],

  SALIDA: [
    "CONSUMO INTERNO",
    "DONACIONES",
    "MERMA",
    "REPOSICIÓN",
    "AJUSTE"
  ]
};

// ==========================================
// VALIDACIONES
// ==========================================
function esAdministrador(req) {
  return req.usuarioCaja?.rol === "ADMINISTRADOR";
}

function exigirAdministrador(req) {
  if (!esAdministrador(req)) {
    throw fallo(
      403,
      "Esta acción corresponde al administrador."
    );
  }
}

function texto(valor, limite = 2000) {
  if (valor === undefined || valor === null) {
    return "";
  }

  if (
    typeof valor !== "string" ||
    valor.length > limite
  ) {
    throw fallo(
      400,
      "Revise el texto ingresado: supera el límite o no es válido."
    );
  }

  return valor.trim();
}

function identificador(valor) {
  if (
    typeof valor !== "string" ||
    !/^[a-f\d]{24}$/i.test(valor)
  ) {
    throw fallo(
      400,
      "Identificador de documento o producto inválido."
    );
  }

  return new mongoose.Types.ObjectId(valor);
}

function fechaComercial(valor) {
  if (
    typeof valor !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(valor)
  ) {
    throw fallo(400, "Seleccione una fecha válida.");
  }

  const fecha = new Date(
    `${valor}T00:00:00.000Z`
  );

  if (
    !Number.isFinite(fecha.getTime()) ||
    fecha.toISOString().slice(0, 10) !== valor
  ) {
    throw fallo(400, "Seleccione una fecha válida.");
  }

  return fecha;
}

function hoyVenezuela() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Caracas",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function sedeAutorizada(req, valor) {
  if (!SEDES.includes(valor)) {
    throw fallo(
      400,
      "Seleccione una sede válida."
    );
  }

  comprobarAcceso(req, valor);

  return valor;
}

function numeroPagina(
  valor,
  predeterminado,
  maximo
) {
  const numero = valor === undefined
    ? predeterminado
    : Number(valor);

  if (
    !Number.isSafeInteger(numero) ||
    numero < 1 ||
    numero > maximo
  ) {
    throw fallo(
      400,
      "La página o el límite solicitado no es válido."
    );
  }

  return numero;
}

function responderError(res, error) {
  console.error(
    "Error consultando documentos de inventario:",
    error
  );

  const mensaje = error.estado
    ? error.message
    : "No se pudieron consultar los documentos.";

  return res.status(error.estado || 500).json({
    ok: false,
    error: mensaje,
    mensaje
  });
}

function comprobarVersion(documento, version) {
  if (
    !Number.isSafeInteger(version) ||
    version !== documento.__v
  ) {
    throw fallo(
      409,
      "El documento cambió. Actualice el listado y vuelva a revisarlo."
    );
  }
}

// ==========================================
// OPCIONES PARA LOS FORMULARIOS
// ==========================================
export async function opcionesDocumentos(req, res) {
  try {
    const sede = sedeAutorizada(
      req,
      req.query.sede
    );

    return res.json({
      ok: true,
      sede,
      motivos: MOTIVOS,
      esAdministrador: esAdministrador(req)
    });
  } catch (error) {
    return responderError(res, error);
  }
}

// ==========================================
// LISTADO CON FILTROS Y PAGINACIÓN
// ==========================================
export async function listarDocumentos(req, res) {
  let session;

  try {
    const sede = sedeAutorizada(
      req,
      req.query.sede
    );

    const filtro = { sede };

    if (
      req.query.tipo &&
      req.query.tipo !== "TODOS"
    ) {
      if (!TIPOS.includes(req.query.tipo)) {
        throw fallo(
          400,
          "Tipo de documento inválido."
        );
      }

      filtro.tipo = req.query.tipo;
    }

    if (
      req.query.estado &&
      req.query.estado !== "TODOS"
    ) {
      if (
        !["PENDIENTE", "VERIFICADO"].includes(
          req.query.estado
        )
      ) {
        throw fallo(
          400,
          "Estado de documento inválido."
        );
      }

      filtro.estado = req.query.estado;
    }

    if (req.query.desde || req.query.hasta) {
      const desde = fechaComercial(req.query.desde);
      const hasta = fechaComercial(req.query.hasta);

      if (desde > hasta) {
        throw fallo(
          400,
          "Revise el rango de fechas."
        );
      }

      filtro.fecha = {
        $gte: desde,
        $lt: new Date(
          hasta.getTime() + 86400000
        )
      };
    }

    const page = numeroPagina(
      req.query.page,
      1,
      1000000
    );

    const limit = numeroPagina(
      req.query.limit,
      20,
      100
    );

    let respuesta;

    session =
      await mongoose.connection.startSession();

    await session.withTransaction(
      async () => {
        const total = await DocumentoInventario
          .countDocuments(filtro)
          .session(session);

        const documentos = await DocumentoInventario
          .find(filtro)
          .select("-claveOperacion -firmaOperacion")
          .populate(
            "registradoPor",
            "nombre usuario"
          )
          .populate(
            "verificadoPor",
            "nombre usuario"
          )
          .sort({
            fecha: -1,
            createdAt: -1,
            _id: -1
          })
          .skip((page - 1) * limit)
          .limit(limit)
          .session(session)
          .lean();

        respuesta = {
          ok: true,
          documentos,
          total,
          page,
          totalPages: Math.max(
            1,
            Math.ceil(total / limit)
          ),
          esAdministrador: esAdministrador(req)
        };
      },
      {
        readConcern: {
          level: "snapshot"
        },
        readPreference: "primary"
      }
    );

    return res.json(respuesta);
  } catch (error) {
    return responderError(res, error);
  } finally {
    if (session) {
      try {
        await session.endSession();
      } catch {
        // Mantener el resultado de la consulta.
      }
    }
  }
}

// ==========================================
// CONSULTAR UN DOCUMENTO COMPLETO
// ==========================================
export async function obtenerDocumento(req, res) {
  try {
    const documento = await DocumentoInventario
      .findById(
        identificador(req.params.id)
      )
      .select("-claveOperacion -firmaOperacion")
      .populate(
        "registradoPor",
        "nombre usuario"
      )
      .populate(
        "verificadoPor",
        "nombre usuario"
      )
      .populate(
        "historialRevision.usuarioId",
        "nombre usuario"
      )
      .lean();

    if (!documento) {
      throw fallo(
        404,
        "Documento no encontrado."
      );
    }

    sedeAutorizada(req, documento.sede);

    return res.json({
      ok: true,
      documento,
      esAdministrador: esAdministrador(req)
    });
  } catch (error) {
    return responderError(res, error);
  }
}

// ==========================================
// EXISTENCIA GENERAL DEL PRODUCTO
// ==========================================
function filtroSedeDocumento(sede) {
  return sede === "MONASTERIO"
    ? { sede }
    : {
        $or: [
          { sede: "TIENDITA" },
          { sede: { $exists: false } }
        ]
      };
}

async function existenciaDocumento(
  producto,
  sede,
  session
) {
  const saldo = await saldoInventario(
    producto,
    sede,
    session
  );

  if (saldo.stockReal === null) {
    throw fallo(
      409,
      "El inventario contiene facturas pendientes de revisión."
    );
  }

  return saldo.stockReal;
}

// CONTROL DE ENTRADAS MANUALES QUE PUEDEN REPETIR PEDIDOS
async function comprobarDuplicidadManual(req,session,{tipo,sede,fecha,motivo,documento=null,accion,filas}){
  if(tipo!=="ENTRADA"||sede!=="TIENDITA"||!["PRODUCCIÓN DEL MONASTERIO","REPOSICIÓN"].includes(motivo))return null;
  const autorizacion=req.body?.autorizacionDuplicidad;
  if(autorizacion!==undefined&&!esAdministrador(req)){
    throw fallo(403,"Solamente la administradora puede autorizar una posible duplicidad.");
  }
  const coincidencias=[];
  for(const fila of filas){
    const anterior=fila.cantidadAnterior??0;
    if(fila.cantidad<=anterior)continue;
    const posibles=await buscarDuplicidadEntradaPedido({
      sede,
      fecha,
      productoId:fila.productoId,
      cantidad:fila.cantidad,
      motivo,
      origen:"MANUAL",
      excluirEntradaId:fila.entradaId,
      session
    });
    for(const posible of posibles){
      coincidencias.push({
        ...posible,
        descripcion:fila.descripcion,
        cantidadAnterior:anterior,
        cantidadAdicional:fila.cantidad-anterior,
        coincideCantidadAdicional:Math.abs(posible.cantidadRegistrada-(fila.cantidad-anterior))<=0.0000001,
        entradaManualId:fila.entradaId?String(fila.entradaId):null
      });
    }
  }
  if(!coincidencias.length){
    if(autorizacion!==undefined){
      throw fallo(409,"Las entradas cambiaron desde la revisión. Consulte y confirme nuevamente sin la autorización anterior.");
    }
    return null;
  }
  const revisionDuplicidad=createHash("sha256").update(JSON.stringify({
    accion,
    sede,
    fecha,
    motivo,
    documentoId:documento?String(documento._id):null,
    version:documento?.__v??null,
    filas:filas.map(f=>({
      productoId:String(f.productoId),
      cantidad:f.cantidad,
      cantidadAnterior:f.cantidadAnterior??0,
      entradaId:f.entradaId?String(f.entradaId):null
    })).sort((a,b)=>a.productoId.localeCompare(b.productoId)),
    coincidencias:[...coincidencias].sort((a,b)=>
      a.productoId.localeCompare(b.productoId)||a.entradaId.localeCompare(b.entradaId)
    )
  })).digest("hex");
  if(!autorizacion||autorizacion.revision!==revisionDuplicidad){
    advertirDuplicidadEntradaPedido(
      coincidencias.map(c=>({...c,revisionDuplicidad}))
    );
  }
  if(typeof autorizacion!=="object"||Array.isArray(autorizacion)){
    throw fallo(400,"Autorización de duplicidad inválida.");
  }
  const autorizada=autorizarDuplicidadEntradaPedido(req,autorizacion);
  return {...autorizada,revisionDuplicidad,coincidencias};
}

// ==========================================
// CREAR DOCUMENTO CON TODOS SUS ARTÍCULOS
// ==========================================
export async function crearDocumento(
  req,
  session,
  operacion
) {
  const body = req.body || {};
  const tipo = body.tipo;

  const sede = sedeAutorizada(req, body.sede);
  const fecha = fechaComercial(body.fecha);
  const motivo = texto(body.motivo, 100);
  const observaciones = texto(body.observaciones);

  if (
    !TIPOS.includes(tipo) ||
    !MOTIVOS[tipo].includes(motivo)
  ) {
    throw fallo(
      400,
      "Seleccione un tipo y un motivo válidos. " +
      "Las compras y los envíos se registran desde sus módulos."
    );
  }

  if (body.fecha > hoyVenezuela()) {
    throw fallo(
      400,
      "No registre documentos con fecha futura."
    );
  }

  if (motivo === "AJUSTE") {
    exigirAdministrador(req);
  }

  if (
    !Array.isArray(body.detalles) ||
    !body.detalles.length ||
    body.detalles.length > 200
  ) {
    throw fallo(
      400,
      "Incluya entre 1 y 200 artículos."
    );
  }

  await comprobarDiaHuevos(
    body.fecha,
    sede,
    session
  );

  if(tipo==="ENTRADA"){
  const existente=await DocumentoInventario.findOne({
    tipo,
    sede,
    fecha,
    motivo
  }).select("referencia estado cierre").session(session).lean();
  if(existente){
    throw fallo(409,`Ya existe la entrada ${existente.referencia} para esta fecha y motivo. Busque el documento y utilice VER DETALLE para agregar o modificar productos.`);
  }
}
const referencia=await siguienteReferenciaDocumento(tipo,session);

  const configHuevos = await ConfiguracionHuevos
    .findById("HUEVOS")
    .session(session)
    .lean();

  const idsHuevos = configHuevos
    ? [
        configHuevos.productoMonasterioId,
        configHuevos.productoTienditaId
      ].map(String)
    : [];

  const usados = new Set();
  const detalles = [];

  const filas = body.detalles
    .map(fila => {
      if (!fila || typeof fila !== "object") {
        throw fallo(
          400,
          "Hay un artículo inválido."
        );
      }

      const productoId = identificador(
        fila.productoId
      );

      const cantidad = fila.cantidad;

      if (
        typeof cantidad !== "number" ||
        !Number.isFinite(cantidad) ||
        cantidad <= 0
      ) {
        throw fallo(
          400,
          "Todas las cantidades deben ser números mayores que cero."
        );
      }

      if (usados.has(String(productoId))) {
        throw fallo(
          400,
          "Un producto está repetido. " +
          "Coloque su cantidad en una sola fila."
        );
      }

      usados.add(String(productoId));

      return {
        productoId,
        cantidad
      };
    })
    .sort((a, b) =>
      String(a.productoId).localeCompare(
        String(b.productoId)
      )
    );

  for (const fila of filas) {
    const producto = await Producto
      .findById(fila.productoId)
      .session(session)
      .lean();

    if (!producto) {
      throw fallo(
        404,
        "Uno de los productos ya no existe. " +
        "Actualice el formulario."
      );
    }

    if ((producto.sede || "TIENDITA") !== sede) {
      throw fallo(
        400,
        `El producto ${producto.codigo} pertenece a otra sede.`
      );
    }

    if (
      idsHuevos.includes(String(producto._id))
    ) {
      throw fallo(
        409,
        `El producto ${producto.codigo} se registra ` +
        "desde el módulo de huevos para conservar su seguimiento."
      );
    }

    const entradaControlada = await Entrada
      .findOne({
        productoId: producto._id,
        $or: [
          { loteId: { $ne: null } },
          { produccionId: { $ne: null } }
        ]
      })
      .select("_id")
      .session(session)
      .lean();

    if (entradaControlada) {
      throw fallo(
        409,
        `El producto ${producto.codigo} tiene ` +
        "seguimiento por lote. Registre su movimiento " +
        "desde el módulo del lote."
      );
    }

    if (
      tipo === "ENTRADA" &&
      motivo === "PRODUCCIÓN DEL MONASTERIO" &&
      producto.origen !== "PRODUCCION_MONASTERIO"
    ) {
      throw fallo(
        400,
        `El producto ${producto.codigo} no está ` +
        "marcado como producción del Monasterio."
      );
    }

    // Coordinar documentos del mismo producto.
    // Esto no cambia el stock inicial.
    await Producto.updateOne(
      { _id: producto._id },
      { $inc: { __v: 1 } },
      { session }
    );

    if (tipo === "SALIDA") {
      const saldo = await existenciaDocumento(
        producto,
        sede,
        session
      );

      if (fila.cantidad > saldo + 0.0000001) {
        throw fallo(
          409,
          `Existencia insuficiente del producto ` +
          `${producto.codigo}. Disponible: ${saldo}.`
        );
      }
    }

    detalles.push({
      productoId: producto._id,
      codigo: producto.codigo,
      descripcion: producto.descripcion,
      categoria: producto.categoria || "",
      unidad: producto.medida || "",
      cantidad: fila.cantidad,

      ...(
        tipo === "ENTRADA" &&
        motivo === "PRODUCCIÓN DEL MONASTERIO"
          ? {
              precioVenta: Number(
                producto.venta || 0
              )
            }
          : {}
      )
    });
  }

  const autorizacionDuplicidad=await comprobarDuplicidadManual(req,session,{
    tipo,
    sede,
    fecha,
    motivo,
    accion:"CREAR_DOCUMENTO",
    filas:detalles
  });

  // Comparar los artículos sin depender de su orden.
  const firmaArticulos = lista =>
    lista
      .map(fila =>
        `${fila.productoId}:${fila.cantidad}`
      )
      .sort()
      .join("|");

  const candidatos = await DocumentoInventario
    .find({
      tipo,
      sede,
      fecha,
      motivo
    })
    .select(
      "referencia detalles.productoId detalles.cantidad"
    )
    .session(session)
    .lean();

  const posible = candidatos.find(
    documento =>
      firmaArticulos(documento.detalles) ===
      firmaArticulos(detalles)
  );

  if (
    posible &&
    body.confirmarPosibleDuplicado !== true
  ) {
    throw fallo(
      409,
      `POSIBLE DUPLICADO: ${posible.referencia} ` +
      "tiene la misma fecha, motivo, productos y cantidades. " +
      "Revise ese documento antes de confirmar otro registro."
    );
  }

  if (posible) {
    const motivoRepeticion = texto(
      body.motivoRepeticion,
      500
    );

    if (!motivoRepeticion) {
      throw fallo(
        400,
        "Indique por qué corresponde registrar " +
        "otro documento con los mismos datos."
      );
    }

    if (
      (observaciones + motivoRepeticion).length >
      1900
    ) {
      throw fallo(
        400,
        "Acorte las observaciones y el motivo de repetición."
      );
    }
  }

  const documento = new DocumentoInventario({
    tipo,
    referencia,
    fecha,
    sede,
    motivo,

    observaciones: posible
      ? (
          `${observaciones}\n` +
          `Registro similar a ${posible.referencia}: ` +
          texto(body.motivoRepeticion, 500)
        ).trim()
      : observaciones,

    registradoPor: req.usuarioCaja._id,
    estado: "PENDIENTE",
    detalles,
    ...operacion
  });

  const Modelo =
    tipo === "ENTRADA" ? Entrada : Salida;

  for (const detalle of documento.detalles) {
    const movimiento = new Modelo({
      fecha,
      sede,
      categoria: detalle.categoria,
      productoId: detalle.productoId,
      codigo: detalle.codigo,
      cantidad: detalle.cantidad,
      observacion: motivo,

      ...(tipo === "ENTRADA"
        ? {
            precioCompra:
              motivo === "PRODUCCIÓN DEL MONASTERIO"
                ? 0
                : null,

            precioVenta:
              detalle.precioVenta ?? null
          }
        : {})
    });

    await movimiento.save({ session });

    if (tipo === "ENTRADA") {
      detalle.entradaId = movimiento._id;
    } else {
      detalle.salidaId = movimiento._id;
    }
  }

  await documento.save({session});
  if(autorizacionDuplicidad){
    await auditarDocumento(req,session,"AUTORIZACION_DUPLICIDAD_PEDIDO",null,documento.toObject(),{
      operacion:"CREAR_DOCUMENTO",
      autorizacionDuplicidad,
      claveOperacion:body.claveOperacion
    });
  }
  return {
    ok: true,
    id: String(documento._id),
    referencia,
    mensaje:
      "Documento guardado. " +
      "Pendiente de revisión administrativa."
  };
}

// ==========================================
// REVISIÓN ADMINISTRATIVA
// ==========================================
async function cargarDocumentoParaCambiar(
  req,
  session
) {
  const documento = await DocumentoInventario
    .findById(
      identificador(req.params.id)
    )
    .session(session);

  if (!documento) {
    throw fallo(
      404,
      "Documento no encontrado."
    );
  }

  sedeAutorizada(req, documento.sede);

  comprobarVersion(
    documento,
    req.body?.versionEsperada
  );

  return documento;
}

async function comprobarArticulosDocumento(
  documento,
  session
) {
  if (!documento.detalles.length) {
    throw fallo(
      409,
      "El documento no contiene artículos."
    );
  }

  const Modelo = documento.tipo === "ENTRADA"
    ? Entrada
    : Salida;

  const vistos = new Set();

  for (const detalle of documento.detalles) {
    const movimientoId =
      documento.tipo === "ENTRADA"
        ? detalle.entradaId
        : detalle.salidaId;

    if (
      !movimientoId ||
      vistos.has(String(movimientoId))
    ) {
      throw fallo(
        409,
        "El documento tiene movimientos faltantes " +
        "o repetidos. Revíselo antes de verificarlo."
      );
    }

    vistos.add(String(movimientoId));

    const movimiento = await Modelo
      .findById(movimientoId)
      .session(session)
      .lean();

    if (
      !movimiento ||
      String(movimiento.productoId) !==
        String(detalle.productoId) ||
      Number(movimiento.cantidad) !==
        Number(detalle.cantidad) ||
      (movimiento.sede || "TIENDITA") !==
        documento.sede ||
      new Date(movimiento.fecha)
        .toISOString()
        .slice(0, 10) !==
        documento.fecha.toISOString().slice(0, 10) ||
      movimiento.observacion !==
        documento.motivo ||
      Number(movimiento.codigo) !==
        Number(detalle.codigo) ||
      (movimiento.categoria || "") !==
        (detalle.categoria || "")
    ) {
      throw fallo(
        409,
        `El movimiento del producto ${detalle.codigo} ` +
        "no coincide con el documento. " +
        "Revise la diferencia antes de verificar."
      );
    }

    // Coordinar la revisión con los cambios del movimiento.
    await Modelo.updateOne(
      { _id: movimientoId },
      { $inc: { __v: 1 } },
      { session }
    );
  }
}

async function auditarDocumento(
  req,
  session,
  accion,
  antes,
  despues,
  contexto = {}
) {
  await mongoose.connection.db
    .collection("auditoriaDocumentosInventario")
    .insertOne(
      {
        documentoId: despues?._id || antes?._id,
        referencia:
          despues?.referencia || antes?.referencia,
        accion,
        ...contexto,
        usuarioId: req.usuarioCaja._id,
        fecha: new Date(),
        antes: antes || null,
        despues: despues || null
      },
      { session }
    );
}

// =========================================================
// REVISIÓN ADMINISTRATIVA DEL DOCUMENTO
// =========================================================
export async function revisarDocumento(req,session){
  exigirAdministrador(req);
  const accion=req.body?.accion;
  const observacion=texto(req.body?.observacion);

  if(!["VERIFICAR","REABRIR"].includes(accion)){
    throw fallo(400,"Seleccione una acción de revisión válida.");
  }

  if(accion==="REABRIR"&&!observacion){
    throw fallo(400,"Indique el motivo para reabrir el documento.");
  }

  const documento=await cargarDocumentoParaCambiar(req,session);
  const antes=documento.toObject();

  // =========================================================
  // VERIFICAR DOCUMENTO
  // =========================================================
  if(accion==="VERIFICAR"){
    if(documento.estado!=="PENDIENTE"){
      throw fallo(409,"Este documento ya está verificado. Actualice el listado.");
    }

    await comprobarArticulosDocumento(documento,session);

    documento.estado="VERIFICADO";
    documento.verificadoPor=req.usuarioCaja._id;
    documento.fechaVerificacion=new Date();

  // =========================================================
  // REABRIR DOCUMENTO
  // =========================================================
  }else{
    if(documento.estado!=="VERIFICADO"){
      throw fallo(409,"Este documento ya está pendiente de revisión. Actualice el listado.");
    }

    documento.estado="PENDIENTE";
    documento.verificadoPor=null;
    documento.fechaVerificacion=null;
  }

  // =========================================================
  // REGISTRAR HISTORIAL DE REVISIÓN
  // =========================================================
  documento.historialRevision.push({
    accion,
    usuarioId:req.usuarioCaja._id,
    fecha:new Date(),
    observacion
  });

  await documento.save({session});

  // =========================================================
  // AUDITORÍA
  // =========================================================
  await auditarDocumento(
    req,
    session,
    accion,
    antes,
    documento.toObject()
  );

  // =========================================================
  // RESPUESTA
  // =========================================================
  return {
    ok:true,
    id:String(documento._id),
    referencia:documento.referencia,
    estado:documento.estado,
    version:documento.__v,
    mensaje:accion==="VERIFICAR"
      ?"Documento verificado. Queda bloqueado para modificaciones y eliminación."
      :"Documento reabierto. Queda pendiente de revisión. Los cierres de caja y de mes siguen vigentes."
  };
}

// ==========================================
// ELIMINAR DOCUMENTO COMPLETO
// ==========================================
export async function eliminarDocumento(
  req,
  session
) {
  const documento =
    await cargarDocumentoParaCambiar(
      req,
      session
    );
  if(documento.envioUnificadoId)throw fallo(409,"Este documento pertenece a una salida unificada. No modifique sus movimientos por separado.");

    if(documento.tipo==="ENTRADA"){
  const automaticas=await Entrada.exists({
    _id:{$in:documento.detalles.map(d=>d.entradaId).filter(Boolean)},
    $or:[
      {pedidoId:{$ne:null}},
      {despachoPedidoId:{$ne:null}},
      {articuloPedidoId:{$ne:null}}
    ]
  }).session(session);
  if(automaticas){
    throw fallo(409,"Este documento contiene entradas automáticas de pedidos y no puede eliminarse completamente.");
  }
}

  const rol = req.usuarioCaja?.rol;

  if (
    !["ADMINISTRADOR", "SUPERVISOR"].includes(rol)
  ) {
    throw fallo(
      403,
      "La eliminación corresponde al administrador o al supervisor."
    );
  }

  if (documento.estado !== "PENDIENTE") {
    throw fallo(
      409,
      "El documento está verificado. " +
      "La administradora debe reabrirlo antes de eliminarlo."
    );
  }

  if (documento.cierre === "S") {
    throw fallo(
      423,
      "El documento pertenece a un período cerrado."
    );
  }

  if (documento.motivo === "AJUSTE") {
    exigirAdministrador(req);
  }

  const motivo = texto(
    req.body?.motivoEliminacion
  );

  if (!motivo) {
    throw fallo(
      400,
      "Indique por qué elimina el documento."
    );
  }

  const fecha = documento.fecha
    .toISOString()
    .slice(0, 10);

  await comprobarDiaHuevos(
    fecha,
    documento.sede,
    session
  );

  await comprobarArticulosDocumento(
    documento,
    session
  );

  const configHuevos = await ConfiguracionHuevos
    .findById("HUEVOS")
    .session(session)
    .lean();

  const idsHuevos = configHuevos
    ? [
        configHuevos.productoMonasterioId,
        configHuevos.productoTienditaId
      ].map(String)
    : [];

  const Modelo = documento.tipo === "ENTRADA"
    ? Entrada
    : Salida;

  const detalles = [...documento.detalles].sort(
    (a, b) =>
      String(a.productoId).localeCompare(
        String(b.productoId)
      )
  );

  for (const detalle of detalles) {
    if (
      idsHuevos.includes(String(detalle.productoId))
    ) {
      throw fallo(
        409,
        "Este producto ahora tiene control de huevos. " +
        "Revise su seguimiento antes de eliminar el documento anterior."
      );
    }

    const producto = await Producto
      .findById(detalle.productoId)
      .session(session)
      .lean();

    if (
      !producto ||
      (producto.sede || "TIENDITA") !==
        documento.sede
    ) {
      throw fallo(
        409,
        `Revise el producto ${detalle.codigo}: ` +
        "ya no existe en la sede del documento."
      );
    }

    const movimientoManual = await Entrada.findById(detalle.entradaId)
  .session(session)
  .lean();

if (documento.tipo === "ENTRADA" && (
  !movimientoManual ||
  movimientoManual.loteId != null ||
  movimientoManual.produccionId != null ||
  movimientoManual.envioId != null
)) {
  throw fallo(409,
    `La entrada del producto ${detalle.codigo} está vinculada ` +
    "a un lote, producción o envío, o ya no existe."
  );
}

    await Producto.updateOne(
      { _id: producto._id },
      { $inc: { __v: 1 } },
      { session }
    );

    if (documento.tipo === "ENTRADA") {
      const saldo = await existenciaDocumento(
        producto,
        documento.sede,
        session
      );

      if (
        saldo - detalle.cantidad <
        -0.0000001
      ) {
        throw fallo(
          409,
          "No puede eliminar: el producto " +
          `${detalle.codigo} quedaría con existencia negativa.`
        );
      }
    }

    const movimientoId =
      documento.tipo === "ENTRADA"
        ? detalle.entradaId
        : detalle.salidaId;

    const eliminado = await Modelo.deleteOne(
      {
        _id: movimientoId,
        productoId: detalle.productoId,
        cantidad: detalle.cantidad,
        cierre: { $ne: "S" },

        gastoId: null,
        loteId: null,
        produccionId: null,
        consumoId: null,
        envioId: null,
        movimientoHuevosId: null,
        grupoGallinasId: null,

        huevosUnidades: {
          $exists: false
        }
      },
      {
        session,
        strictQuery: false
      }
    );

    if (eliminado.deletedCount !== 1) {
      throw fallo(
        409,
        `El movimiento del producto ${detalle.codigo} ` +
        "está cerrado, vinculado o cambió. " +
        "Actualice el documento."
      );
    }
  }

  const antes = documento.toObject();

  await auditarDocumento(
    req,
    session,
    "ELIMINAR",
    antes,
    null
  );

  await mongoose.connection.db
    .collection("auditoriaDocumentosInventario")
    .insertOne(
      {
        documentoId: documento._id,
        referencia: documento.referencia,
        accion: "MOTIVO_ELIMINACION",
        usuarioId: req.usuarioCaja._id,
        fecha: new Date(),
        motivo
      },
      { session }
    );

  const borrado = await DocumentoInventario
    .deleteOne(
      {
        _id: documento._id,
        __v: documento.__v,
        estado: "PENDIENTE",
        cierre: { $ne: "S" }
      },
      { session }
    );

  if (borrado.deletedCount !== 1) {
    throw fallo(
      409,
      "El documento cambió. Actualice el listado."
    );
  }

  return {
    ok: true,
    id: String(documento._id),
    referencia: documento.referencia,
    mensaje:
      "Documento eliminado completo. " +
      "Se conservó la auditoría y el motivo."
  };
}

// ==========================================
// CORREGIR UN ARTÍCULO DEL DOCUMENTO
// ==========================================
async function cambiarArticulo(
  req,
  session,
  eliminar
) {
  const documento = await cargarDocumentoParaCambiar(
    req,
    session
  );
  if(documento.envioUnificadoId)throw fallo(409,"Este documento pertenece a una salida unificada. No modifique sus movimientos por separado.");

  if(documento.tipo!=="ENTRADA"&&!["ADMINISTRADOR","SUPERVISOR"].includes(req.usuarioCaja?.rol)){
  throw fallo(403,"La corrección de salidas corresponde al administrador o al supervisor.");
}

  if (documento.estado !== "PENDIENTE") {
    throw fallo(
      409,
      "Reabra el documento verificado antes de corregirlo."
    );
  }

  if (documento.cierre === "S") {
    throw fallo(
      423,
      "El documento pertenece a un período cerrado."
    );
  }

  if (documento.motivo === "AJUSTE") {
    exigirAdministrador(req);
  }

  const articuloId = identificador(
    req.params.articuloId
  );

  const detalle = documento.detalles.find(
    fila => String(fila._id) === String(articuloId)
  );

  if (!detalle) {
    throw fallo(
      404,
      "Artículo no encontrado en el documento."
    );
  }

  if(documento.tipo==="ENTRADA"){
  const automatica=await Entrada.exists({
    _id:detalle.entradaId,
    $or:[
      {pedidoId:{$ne:null}},
      {despachoPedidoId:{$ne:null}},
      {articuloPedidoId:{$ne:null}}
    ]
  }).session(session);
  if(automatica){
    throw fallo(409,"Este artículo fue ingresado automáticamente desde Pedidos. No puede modificarlo ni eliminarlo desde Inventario.");
  }
}

  if (
    eliminar &&
    documento.detalles.length === 1
  ) {
    throw fallo(
      409,
      "No puede quitar el último artículo. " +
      "Utilice Eliminar documento completo."
    );
  }

  const cantidad = eliminar
    ? 0
    : req.body?.cantidad;

  if (
    !eliminar &&
    (
      typeof cantidad !== "number" ||
      !Number.isFinite(cantidad) ||
      cantidad <= 0
    )
  ) {
    throw fallo(
      400,
      "La cantidad debe ser un número mayor que cero."
    );
  }

  const motivo = texto(
    req.body?.motivoCorreccion
  );

  if (!motivo) {
    throw fallo(
      400,
      "Indique el motivo de la corrección."
    );
  }

  await comprobarDiaHuevos(
    documento.fecha.toISOString().slice(0, 10),
    documento.sede,
    session
  );

  await comprobarArticulosDocumento(
    documento,
    session
  );

  const config = await ConfiguracionHuevos
    .findById("HUEVOS")
    .session(session)
    .lean();

  const idsHuevos = config
    ? [
        config.productoMonasterioId,
        config.productoTienditaId
      ].map(String)
    : [];

  if (
    idsHuevos.includes(
      String(detalle.productoId)
    )
  ) {
    throw fallo(
      409,
      "Este producto tiene control de huevos. " +
      "Corríjalo desde su módulo."
    );
  }

  const producto = await Producto
    .findById(detalle.productoId)
    .session(session)
    .lean();

  if (
    !producto ||
    (producto.sede || "TIENDITA") !== documento.sede
  ) {
    throw fallo(
      409,
      "El producto ya no pertenece a la sede del documento."
    );
  }

  const controlado = await Entrada.findOne({
    productoId: detalle.productoId,
    $or: [
      { loteId: { $ne: null } },
      { produccionId: { $ne: null } }
    ]
  })
    .select("_id")
    .session(session)
    .lean();

  if (controlado) {
    throw fallo(
      409,
      "Este producto tiene seguimiento por lote. " +
      "Corríjalo desde su módulo."
    );
  }

  // Coordinar operaciones sobre el mismo producto.
await Producto.updateOne(
  {_id:producto._id},
  {$inc:{__v:1}},
  {session}
);

// Revisar aumentos manuales antes de modificar el movimiento.
const autorizacionDuplicidad=!eliminar&&documento.tipo==="ENTRADA"&&cantidad>detalle.cantidad
  ?await comprobarDuplicidadManual(req,session,{
    tipo:documento.tipo,
    sede:documento.sede,
    fecha:documento.fecha,
    motivo:documento.motivo,
    documento,
    accion:"MODIFICAR_CANTIDAD",
    filas:[{
      productoId:detalle.productoId,
      descripcion:producto.descripcion,
      cantidad,
      cantidadAnterior:detalle.cantidad,
      entradaId:detalle.entradaId
    }]
  }):null;

const antes=documento.toObject();

  const Modelo = documento.tipo === "ENTRADA"
    ? Entrada
    : Salida;

  const movimientoId = documento.tipo === "ENTRADA"
    ? detalle.entradaId
    : detalle.salidaId;

  const filtro = {
    _id: movimientoId,
    productoId: detalle.productoId,
    cantidad: detalle.cantidad,
    cierre: { $ne: "S" },
    gastoId: null,
    loteId: null,
    produccionId: null,
    consumoId: null,
    envioId: null,
    movimientoHuevosId: null,
    grupoGallinasId: null,
    huevosUnidades: { $exists: false }
  };

  let resultado;

  if (eliminar) {
    resultado = await Modelo.deleteOne(
      filtro,
      {
        session,
        strictQuery: false
      }
    );
  } else {
    resultado = await Modelo.updateOne(
      filtro,
      {
        $set: { cantidad },
        $inc: { __v: 1 }
      },
      {
        session,
        strictQuery: false,
        runValidators: true
      }
    );
  }

  const afectados = eliminar
    ? resultado.deletedCount
    : resultado.matchedCount;

  if (afectados !== 1) {
    throw fallo(
      409,
      "El movimiento está cerrado, vinculado o cambió. " +
      "Actualice el documento."
    );
  }

  // Comprobar el saldo con el movimiento corregido.
  // Si falla, la transacción revierte los cambios.
  const saldo = await existenciaDocumento(
    producto,
    documento.sede,
    session
  );

  if (
    !Number.isFinite(saldo) ||
    saldo < -0.0000001
  ) {
    throw fallo(
      409,
      "La corrección dejaría existencias negativas " +
      "o un saldo inválido."
    );
  }

  if (eliminar) {
    documento.detalles = documento.detalles.filter(
      fila => String(fila._id) !== String(articuloId)
    );
  } else {
    detalle.cantidad = cantidad;
  }

  // Consumir la versión incluso si la cantidad es igual.
  documento.markModified("detalles");

  await documento.save({ session });

  await auditarDocumento(
    req,
    session,
    eliminar
      ? "ELIMINAR_ARTICULO"
      : "MODIFICAR_CANTIDAD",
    antes,
    documento.toObject(),
    {
      motivoCorreccion:motivo,
      articuloCorregidoId:articuloId,
      claveOperacion:req.body.claveOperacion,
      ...(autorizacionDuplicidad?{autorizacionDuplicidad}:{})
    }
  );

  return {
    ok: true,
    id: String(documento._id),
    referencia: documento.referencia,
    version: documento.__v,
    mensaje: eliminar
      ? "Artículo eliminado."
      : "Cantidad actualizada."
  };
}

export const modificarCantidadArticulo = (
  req,
  session
) => cambiarArticulo(req, session, false);

export const eliminarArticulo = (
  req,
  session
) => cambiarArticulo(req, session, true);

export async function agregarArticulo(req,session){
  const documento=await cargarDocumentoParaCambiar(req,session);
  if(documento.envioUnificadoId)throw fallo(409,"Este documento pertenece a una salida unificada. No modifique sus movimientos por separado.");
  if(documento.tipo!=="ENTRADA"){
    throw fallo(403,"Esta operación corresponde únicamente a entradas.");
  }
  if(documento.estado!=="PENDIENTE"){
    throw fallo(409,"El documento está verificado. Debe reabrirlo antes de modificarlo.");
  }
  if(documento.cierre==="S"){
    throw fallo(423,"El documento pertenece a un período cerrado.");
  }
  if(documento.motivo==="AJUSTE") exigirAdministrador(req);
  const productoId=identificador(req.body?.productoId);
  const cantidad=req.body?.cantidad;
  if(typeof cantidad!=="number"||!Number.isFinite(cantidad)||cantidad<=0){
    throw fallo(400,"Ingrese una cantidad mayor que cero.");
  }
  if(documento.detalles.length>=200){
    throw fallo(400,"El documento alcanzó el máximo de 200 artículos.");
  }
  if(documento.detalles.some(fila=>
  String(fila.productoId)===String(productoId)&&
  !fila.pedidoId&&!fila.despachoPedidoId&&!fila.articuloPedidoId
)){
  throw fallo(409,"Este producto ya está registrado manualmente. Utilice MODIFICAR para corregir su cantidad.");
}
  const fecha=documento.fecha.toISOString().slice(0,10);
  await comprobarDiaHuevos(fecha,documento.sede,session);
  await comprobarArticulosDocumento(documento,session);
  const producto=await Producto.findById(productoId).session(session).lean();
  if(!producto||(producto.sede||"TIENDITA")!==documento.sede){
    throw fallo(400,"El producto no pertenece a la sede del documento.");
  }
  const config=await ConfiguracionHuevos.findById("HUEVOS").session(session).lean();
  const idsHuevos=config?[config.productoMonasterioId,config.productoTienditaId].map(String):[];
  if(idsHuevos.includes(String(productoId))){
    throw fallo(409,"Registre este producto desde el módulo de huevos.");
  }
  const controlado=await Entrada.findOne({
    productoId,
    $or:[{loteId:{$ne:null}},{produccionId:{$ne:null}}]
  }).select("_id").session(session).lean();
  if(controlado){
    throw fallo(409,"Este producto tiene seguimiento por lote. Regístrelo desde su módulo.");
  }
  const produccion=documento.motivo==="PRODUCCIÓN DEL MONASTERIO";
  if(produccion&&producto.origen!=="PRODUCCION_MONASTERIO"){
    throw fallo(400,"El producto no está marcado como producción del Monasterio.");
  }
  await Producto.updateOne({_id:productoId},{$inc:{__v:1}},{session});
  const autorizacionDuplicidad=await comprobarDuplicidadManual(req,session,{
    tipo:documento.tipo,
    sede:documento.sede,
    fecha:documento.fecha,
    motivo:documento.motivo,
    documento,
    accion:"AGREGAR_ARTICULO",
    filas:[{
      productoId,
      descripcion:producto.descripcion,
      cantidad
    }]
  });
  const antes=documento.toObject();

  const movimiento=new Entrada({
    fecha:documento.fecha,
    sede:documento.sede,
    categoria:producto.categoria||"",
    productoId,
    codigo:producto.codigo,
    cantidad,
    observacion:documento.motivo,
    precioCompra:produccion?0:null,
    precioVenta:produccion?Number(producto.venta||0):null
  });
  await movimiento.save({session});
  documento.detalles.push({
    productoId,
    codigo:producto.codigo,
    descripcion:producto.descripcion,
    categoria:producto.categoria||"",
    unidad:producto.medida||"",
    cantidad,
    entradaId:movimiento._id,
    ...(produccion?{precioVenta:Number(producto.venta||0)}:{})
  });
  await documento.save({session});
    await auditarDocumento(req,session,"AGREGAR_ARTICULO",antes,documento.toObject(),{
    productoAgregadoId:productoId,
    claveOperacion:req.body.claveOperacion,
    ...(autorizacionDuplicidad?{autorizacionDuplicidad}:{})
  });
  return {
    ok:true,
    id:String(documento._id),
    referencia:documento.referencia,
    version:documento.__v,
    mensaje:"Producto agregado correctamente a la entrada."
  };
}