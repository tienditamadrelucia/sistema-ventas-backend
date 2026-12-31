import {ENVIO_UNIFICADO} from "../utils/envioUnificadoInterno.js";
import mongoose from "mongoose";

import Pedido from "../models/Pedido.js";
import Producto from "../models/Producto.js";
import EnvioPedido from "../models/EnvioPedido.js";
import Cliente from "../models/Cliente.js";
import {
  fallo,
  comprobarAcceso
} from "../utils/controlCaja.js";
import {createHash} from "node:crypto";
import {
  buscarDuplicidadEntradaPedido,
  advertirDuplicidadEntradaPedido,
  autorizarDuplicidadEntradaPedido
} from "../utils/duplicidadEntradasPedidos.js";
import {
  siguienteNumeroPedido,
  formatoNumeroPedido
} from "../utils/numeracionPedidos.js";
import Entrada from "../models/Entrada.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import {comprobarPeriodoTrasladado,comprobarAbierta} from "../utils/controlCaja.js";
import {tocarDias} from "../utils/transaccionCaja.js";
import {siguienteReferenciaDocumento} from "../utils/operacionDocumentoInventario.js";
import {configuracionHuevos} from "../utils/inventarioHuevos.js";
import {
  responsablePedido, validarIdPedido, cantidadPedido,
  redondearCantidad, fechaHoraVenezuela, mostrarFechaPedido,
  buscarArticuloPedido, validarCantidadesArticulo,
  pendientesArticulo, calcularEstadoPedido,
  registrarHistorialPedido, semaforoPedido,
  validarLugarEntrega, entregaDirectaRubio,
  mostrarSoloFechaPedido, mostrarSoloHoraPedido
} from "../utils/controlPedidos.js";
import {
  facturacionPedido,
  facturacionPedidos,
  vincularVentaPedido,
  aplicarEntregasFacturadas, opcionesFacturaOrigen, asociarFacturaOrigen
} from "../utils/facturacionPedidos.js";
import {buscarVentaCredito} from "../utils/saldoCredito.js";
import {
  guardarFotografiasPedido,
  eliminarFotografiasPedido,
  urlFotografiaPedido
} from "../utils/fotografiasPedidos.js";

// =============================================
// CONSTANTES
// =============================================

const TIENDITA = "TIENDITA";
const MONASTERIO = "MONASTERIO";

function diaRealPedido(fecha){
  return new Intl.DateTimeFormat("sv-SE",{timeZone:"America/Caracas",year:"numeric",month:"2-digit",day:"2-digit"}).format(fecha);
}
function fechaOperacionPedido(req,fecha,hora){
  if(fecha===undefined&&hora===undefined)return new Date();
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR")throw fallo(403,"Solo la administradora puede indicar otra fecha y hora.");
  const resultado=fechaHoraVenezuela(fecha,hora);
  if(resultado>new Date())throw fallo(400,"No puede registrar una fecha futura.");
  return resultado;
}
async function bloquearFechasPedido(alcances,session){
  await tocarDias(alcances,session);
  for(const {fecha,sede} of alcances){
    await comprobarPeriodoTrasladado(fecha,sede,session);
    await comprobarAbierta(fecha,sede,session);
  }
}
async function actualizarFechasDespachos(pedido,session){
  const filtro={pedidoId:pedido._id,estado:{$ne:"CANCELADO"}};
  const ultimo=await EnvioPedido.findOne(filtro).sort({fechaEnvio:-1}).session(session).lean();
  const recibido=await EnvioPedido.findOne({...filtro,fechaRecepcion:{$ne:null}}).sort({fechaRecepcion:-1}).session(session).lean();
  pedido.fechaUltimoEnvioTiendita=ultimo?.fechaEnvio||null;
  pedido.fechaUltimaRecepcionTiendita=recibido?.fechaRecepcion||null;
}

function filtroProductosPedido(sede) {
  return sede===TIENDITA
    ? {$or:[{sede:TIENDITA},{sede:{$exists:false}}]}
    : {sede:MONASTERIO};
}

function sedeOperacionPedido(req) {
  const sede = req.body?.sede ?? req.query?.sede ?? TIENDITA;
  comprobarAcceso(req, sede);
  return sede;
}

function comprobarOrigenPedido(pedido, sede) {
  if ((pedido.sedeOrigen || TIENDITA) !== sede) {
    throw fallo(403, "El pedido pertenece a otra sede.");
  }
}

const CATEGORIAS = [
  "ORNAMENTOS",
  "MANUALIDADES",
  "GRANJA",
  "COMIDAS"
];

const ESTADOS_FINALIZADOS = [
  "ENTREGADO",
  "CANCELADO"
];

// =============================================
// RESPUESTA DE ERRORES
// =============================================

function responderErrorPedido(res,error){
  let estado=error.estado||500;
  let mensaje=error.estado?error.message:"No se pudo completar la operación del pedido.";
  if(error.name==="ValidationError"){
    estado=400;
    mensaje=error.message;
  }
  if(error.name==="VersionError"){
    estado=409;
    mensaje="Otra usuaria modificó este pedido. Actualice la información e intente nuevamente.";
  }
  if(error.code===11000){
    estado=409;
    mensaje="Se produjo un conflicto de numeración. Intente nuevamente.";
  }
  if(estado===500){
    console.error("Error en pedidos:",error);
  }
  return res.status(estado).json({
    ok:false,
    mensaje,
    msg:mensaje,
    error:mensaje,
    ...(estado===409&&error.codigo==="POSIBLE_DUPLICIDAD_PEDIDO"?{
      codigo:error.codigo,
      coincidencias:error.coincidencias||[],
      revisionDuplicidad:error.revisionDuplicidad,
      requiereAutorizacion:true,
      esAdministrador:res.req?.usuarioCaja?.rol==="ADMINISTRADOR"
    }:{})
  });
}

// =============================================
// VALIDAR TEXTOS
// =============================================

function textoPedido(
  valor,
  maximo = 500,
  obligatorio = false
) {

  if (
    valor !== undefined &&
    valor !== null &&
    typeof valor !== "string"
  ) {

    throw fallo(
      400,
      "El texto ingresado no es válido."
    );

  }

  const texto = String(
    valor ?? ""
  ).trim();

  if (obligatorio && !texto) {

    throw fallo(
      400,
      "Debe completar los campos obligatorios."
    );

  }

  if (texto.length > maximo) {

    throw fallo(
      400,
      `El texto no puede superar ${maximo} caracteres.`
    );

  }

  return texto;

}

// =============================================
// OBTENER PEDIDO
// =============================================

async function obtenerPedidoInterno(
  id,
  session
) {

  validarIdPedido(id);

  const pedido = await Pedido.findById(id)
    .session(session || null);

  if (!pedido) {

    throw fallo(
      404,
      "No se encontró el pedido solicitado."
    );

  }

  return pedido;

}

// =============================================
// COMPROBAR PEDIDO ACTIVO
// =============================================

function comprobarPedidoActivo(pedido) {

  if (
    ESTADOS_FINALIZADOS.includes(
      pedido.estado
    )
  ) {

    throw fallo(
      409,
      "Este pedido ya está finalizado."
    );

  }

}

// =============================================
// COMPROBAR PEDIDO SIN ENVIAR
// =============================================

function comprobarPedidoSinEnviar(pedido) {
  comprobarPedidoActivo(pedido);
  const tieneMovimientos = pedido.articulos.some(a =>
    a.cantidadPreparada > 0 ||
    a.cantidadEnviada > 0 ||
    a.cantidadRecibida > 0 ||
    a.cantidadEntregada > 0
  );
  if (pedido.estado !== "SIN_ENVIAR" || tieneMovimientos ||
      pedido.fechaInicioElaboracion || pedido.fechaEnvioMonasterio) {
    throw fallo(409, "El pedido ya fue procesado y no puede modificarse como borrador.");
  }
}

// =============================================
// ACTUALIZAR ESTADO GENERAL
// =============================================

function actualizarEstadoPedido(pedido) {

  const anterior = pedido.estado;

  pedido.estado = calcularEstadoPedido(
    pedido
  );

  return {

    estadoAnterior: anterior,

    estadoNuevo: pedido.estado

  };

}

// =============================================
// TRANSACCIONES DE PEDIDOS
// =============================================

async function transaccionPedido(operacion,externa=null) {
  if(externa)return operacion(externa);

  const session = await mongoose.startSession();

  try {

    let resultado;

    await session.withTransaction(

      async () => {

        resultado = await operacion(session);

      },

      {
        readConcern: {
          level: "snapshot"
        },

        writeConcern: {
          w: "majority"
        }
      }

    );

    return resultado;

  } finally {

    await session.endSession();

  }

}
// =============================================
// VALIDAR OPCIONES DE FORMULARIO
// =============================================

function opcionPedido(
  valor,
  opciones,
  mensaje
) {

  const opcion = textoPedido(valor, 50)
    .toUpperCase();

  if (!opciones.includes(opcion)) {

    throw fallo(400, mensaje);

  }

  return opcion;

}

// =============================================
// VALIDAR MEDIDAS DEL ALTAR
// =============================================

function medidaAltar(valor, nombre) {

  if (
    valor === undefined ||
    valor === null ||
    valor === ""
  ) {
    return null;
  }

  const medida = cantidadPedido(
    valor,
    nombre === "caída"
  );

  if (medida > 10000) {

    throw fallo(
      400,
      `Revise la medida de ${nombre} del altar.`
    );

  }

  return medida;

}

// =============================================
// PREPARAR MEDIDAS DEL MANTEL
// =============================================

function prepararMedidasAltar(datos) {

  const medidas = datos.medidasAltar || {};

  return {

    ancho: medidaAltar(
      medidas.ancho,
      "ancho"
    ),

    largo: medidaAltar(
      medidas.largo,
      "largo"
    ),

    caida: medidaAltar(
      medidas.caida,
      "caída"
    ),

    unidad: "cm"

  };

}

// =============================================
// PREPARAR ARTÍCULO DEL PEDIDO
// =============================================

// PREPARAR ARTÍCULO DEL PEDIDO
async function prepararArticuloPedido(datos,session,sede) {
  if (!datos || typeof datos!=="object" || Array.isArray(datos)) {
    throw fallo(400,"Los datos del artículo no son válidos.");
  }
  validarIdPedido(datos.productoId);
  const producto=await Producto.findOne({
    _id:datos.productoId,
    disponibleParaPedidos:true,
    ...filtroProductosPedido(sede)
  }).session(session||null);
  if (!producto) {
    throw fallo(404,`El producto no existe o no está habilitado para pedidos en ${sede}.`);
  }
  if (!CATEGORIAS.includes(producto.categoriaPedido)) {
    throw fallo(400,`El producto ${producto.descripcion} no tiene una categoría de pedido válida.`);
  }
  const categoria=producto.categoriaPedido;
  const tipoFormulario=producto.tipoFormularioPedido||"GENERAL";
  const articulo={
    productoId:producto._id,
    codigo:producto.codigo,
    descripcion:producto.descripcion,
    medida:producto.medida||"",
    categoria,
    tipoFormulario,
    cantidad:cantidadPedido(datos.cantidad),
    cantidadPreparada:0,
    cantidadEnviada:0,
    cantidadRecibida:0,
    cantidadEntregada:0,
    observaciones:textoPedido(datos.observaciones,2000),
    fotografias:[]
  };
  // ORNAMENTOS
  if (categoria==="ORNAMENTOS") {
    articulo.color=textoPedido(datos.color,100);
    articulo.talla=textoPedido(datos.talla,100);
    articulo.medidasEspeciales=textoPedido(datos.medidasEspeciales,1000);
    articulo.bordado=textoPedido(datos.bordado,1000);
    if (tipoFormulario==="MANTEL") {
      articulo.medidasAltar=prepararMedidasAltar(datos);
    }
  }
  // COMIDAS
  if (categoria==="COMIDAS") {
    if (["COMBO","EMPLATADO"].includes(tipoFormulario)) {
      articulo.tipoCarne=opcionPedido(
        datos.tipoCarne,
        ["PERNIL","GALLINA","NO APLICA"],
        "Debe seleccionar pernil o gallina."
      );
    }
    if (tipoFormulario==="EMPLATADO") {
      articulo.presentacion=opcionPedido(
        datos.presentacion||"EMPLATADO CALIENTE",
        ["EMPLATADO CALIENTE","SIN EMPLATAR FRÍO"],
        "Seleccione una presentación válida."
      );
    }
    if (tipoFormulario==="PONCHE") {
      articulo.sabor=textoPedido(datos.sabor,150,true);
    }
  }
  validarCantidadesArticulo(articulo);
  return articulo;
}
// PREPARAR TODOS LOS ARTÍCULOS
async function prepararArticulosPedido(datos,session,sede) {
  if (!Array.isArray(datos)||!datos.length) {
    throw fallo(400,"Debe agregar al menos un artículo al pedido.");
  }
  if (datos.length>100) {
    throw fallo(400,"El pedido no puede contener más de 100 artículos.");
  }
  const articulos=[];
  for (const datosArticulo of datos) {
    articulos.push(await prepararArticuloPedido(datosArticulo,session,sede));
  }
  return articulos;
}

// =============================================
// VALIDAR ARTÍCULOS ANTES DE ENVIAR
// =============================================

function validarArticulosParaEnvio(pedido) {
  if (!pedido.articulos?.length) {
    throw fallo(
      400,
      "El pedido no contiene artículos."
    );
  }
  for (const articulo of pedido.articulos) {
    validarCantidadesArticulo(articulo);

    // Los manteles deben tener sus medidas
    // completas antes de enviar el pedido.

    if (
      articulo.tipoFormulario === "MANTEL"
    ) {

      const medidas = articulo.medidasAltar;

      if (
        !medidas ||
        !Number.isFinite(medidas.ancho) ||
        medidas.ancho <= 0 ||
        !Number.isFinite(medidas.largo) ||
        medidas.largo <= 0 ||
        !Number.isFinite(medidas.caida) ||
        medidas.caida < 0
      ) {

        throw fallo(

          400,

          `Complete las medidas del altar para ` +
          `${articulo.descripcion}: ` +
          "ancho, largo y caída."

        );

      }

    }

    if (
      articulo.tipoFormulario === "PONCHE" &&
      !articulo.sabor?.trim()
    ) {

      throw fallo(

        400,

        `Debe indicar el sabor de ` +
        `${articulo.descripcion}.`

      );

    }

    if (
      articulo.categoria === "COMIDAS" &&
      ["COMBO", "EMPLATADO"].includes(
        articulo.tipoFormulario
      ) &&
      !["PERNIL", "GALLINA", "NO APLICA"].includes(
        articulo.tipoCarne
      )
    ) {

      throw fallo(

        400,

        `Seleccione pernil o gallina para ` +
        `${articulo.descripcion}.`

      );

    }

  }

}
// =============================================
// CONSULTAR PRODUCTOS DISPONIBLES PARA PEDIDOS
// =============================================

export async function productosParaPedidos(
  req,
  res
) {

  try {

    const sede = sedeOperacionPedido(req); const filtro = {
      disponibleParaPedidos: true,
      ...filtroProductosPedido(sede)
    
    };

    const categoria = textoPedido(
      req.query.categoria,
      50
    ).toUpperCase();

    if (categoria) {

      if (!CATEGORIAS.includes(categoria)) {

        throw fallo(
          400,
          "Categoría de pedido inválida."
        );

      }

      filtro.categoriaPedido = categoria;

    }

    const productos = await Producto.find(filtro)

      .select(
        "_id codigo descripcion medida " +
        "categoriaPedido tipoFormularioPedido foto"
      )

      .sort({
        descripcion: 1,
        codigo: 1
      })

      .lean();

    return res.json({

      ok: true,

      productos

    });

  } catch (error) {

    return responderErrorPedido(
      res,
      error
    );

  }

}

// DATOS DEL CLIENTE DEL PEDIDO
async function prepararClientePedido(datos, session) {
  if (datos.clienteId) {
    validarIdPedido(datos.clienteId);
    const cliente = await Cliente.findById(datos.clienteId)
      .session(session || null)
      .lean();
    if (!cliente) throw fallo(404, "El cliente seleccionado no existe.");
    return {
      clienteId: cliente._id,
      cliente: textoPedido(cliente.nombreCompleto, 200, true),
      telefono: textoPedido(datos.telefono ?? cliente.telefono, 50)
    };
  }
  return {
    clienteId: null,
    cliente: textoPedido(datos.cliente, 200, true),
    telefono: textoPedido(datos.telefono, 50)
  };
}

// =============================================
// REGISTRAR UN PEDIDO NUEVO
// =============================================

export async function crearPedido(req, res) {
  try {
    const sede = sedeOperacionPedido(req);
    const responsable = responsablePedido(req, sede);
    const datos = req.body || {};
    const lugarEntrega = validarLugarEntrega(datos.lugarEntrega);
    const observaciones = textoPedido(datos.observaciones, 3000);
    const fechaEntrega = fechaHoraVenezuela(datos.fechaEntrega, datos.horaEntrega);
    if (fechaEntrega.getTime() <= Date.now()) {
      throw fallo(400, "La fecha y hora de entrega deben ser posteriores al momento actual.");
    }
    const origen=datos.facturaOrigen;
    let idSolicitud=null,firmaSolicitud=null;
    if(origen!=null){
      if(!origen||typeof origen!=="object"||typeof origen.solicitudId!=="string"||!/^[a-f\d-]{36}$/i.test(origen.solicitudId))throw fallo(400,"Solicitud de pedido desde factura inválida.");
      idSolicitud=new mongoose.Types.ObjectId(createHash("sha256").update(String(req.usuarioCaja._id)+":"+origen.solicitudId).digest("hex").slice(0,24));
      firmaSolicitud=createHash("sha256").update(JSON.stringify(datos)).digest("hex");
    }
    const pedido = await transaccionPedido(async session => {
      if(idSolicitud){
        const previo=await Pedido.findById(idSolicitud).session(session).lean();
        if(previo){
          if(previo.revision!==1||previo.estado!=="SIN_ENVIAR"||previo.historial?.[0]?.cambios?.firmaFacturaOrigen!==firmaSolicitud)throw fallo(409,"Esta solicitud ya creó un pedido. Consulte el pedido "+previo.numero+".");
          return previo;
        }
      }
      const datosCliente = await prepararClientePedido(datos, session);
      const articulos = await prepararArticulosPedido(datos.articulos,session,sede);
      const numero = await siguienteNumeroPedido(session);
      const nuevoPedido = new Pedido({
        ...(idSolicitud?{_id:idSolicitud}:{}),
        numero,
        sedeOrigen: sede,
        sedePreparacion: MONASTERIO,
        lugarEntrega,
        clienteId: datosCliente.clienteId,
        cliente: datosCliente.cliente,
        telefono: datosCliente.telefono,
        fechaPedido: new Date(),
        fechaEntrega,
        responsableRegistro: responsable,
        estado: "SIN_ENVIAR",
        articulos,
        observaciones,
        fotografias: [],
        revision: 1,
        revisionConfirmadaMonasterio: sede === MONASTERIO ? 1 : 0,
        modificacionPendiente: false,
        historial: []
      });
      if (sede === MONASTERIO) validarArticulosParaEnvio(nuevoPedido);
      registrarHistorialPedido(nuevoPedido, {
        accion: "REGISTRO_PEDIDO",
        sede,
        responsable,
        estadoAnterior: "",
        estadoNuevo: "SIN_ENVIAR",
        observaciones: `Pedido registrado en ${sede}. Entrega en ${lugarEntrega}.`,
        ...(origen?{cambios:{firmaFacturaOrigen: firmaSolicitud,facturaOrigen:origen.factura}}:{})
      });
      await nuevoPedido.save({ session });
      if(origen){
        const sedeFactura=entregaDirectaRubio(nuevoPedido)?MONASTERIO:TIENDITA;
        if(sedeFactura!==sede)throw fallo(409,"El lugar de entrega no corresponde a la sede de la factura.");
        const venta=await buscarVentaCredito(Number(origen.factura),sede,session,{obligatoria:true});
        await asociarFacturaOrigen({pedido:nuevoPedido,venta,origen,req,session});
        return await Pedido.findById(nuevoPedido._id).session(session).lean();
      }
      return nuevoPedido.toObject();
    });
    return res.status(201).json({
      ok: true,
      mensaje: sede === MONASTERIO
        ? "Pedido registrado correctamente en el Monasterio."
        : "Pedido registrado correctamente. Pendiente de enviar al Monasterio.",
      pedido: pedidoParaConsulta(pedido)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =============================================
// PREPARAR FOTOGRAFÍAS PARA CONSULTA
// =============================================

function fotografiasParaConsulta(fotografias) {

  return (fotografias || []).map(foto => ({

    ...foto,

    url: urlFotografiaPedido(
      foto.archivo
    )

  }));

}

// =============================================
// PREPARAR PEDIDO PARA MOSTRAR
// =============================================

function pedidoParaConsulta(documento, incluirHistorial = false) {
  const pedido = documento.toObject ? documento.toObject() : documento;
  const lugarEntrega = pedido.lugarEntrega || "SAN CRISTÓBAL";
  const resultado = {
    ...pedido,
    lugarEntrega,
    numeroFormateado: "PED-" + String(pedido.numero).padStart(6, "0"),
    fechaPedidoTexto: mostrarFechaPedido(pedido.fechaPedido),
    fechaEntregaTexto: mostrarFechaPedido(pedido.fechaEntrega),
    fechaEntregaSolo: mostrarSoloFechaPedido(pedido.fechaEntrega),
    horaEntregaTexto: mostrarSoloHoraPedido(pedido.fechaEntrega),
    semaforo: semaforoPedido(pedido),
    fotografias: fotografiasParaConsulta(pedido.fotografias),
    articulos: pedido.articulos.map(articulo => ({
      ...articulo,
      pendientes: pendientesArticulo(articulo, lugarEntrega),
      fotografias: fotografiasParaConsulta(articulo.fotografias)
    }))
  };
  if (!incluirHistorial) delete resultado.historial;
  return resultado;
}

// =============================================
// CONSULTAR PEDIDOS
// =============================================

export async function listarPedidos(
  req,
  res
) {
  try {
    const sede = req.query.sede;
    comprobarAcceso(req, sede);
    const filtro = {};
    // El Monasterio no puede consultar
    // los pedidos que todavía son borradores.
    if (sede === MONASTERIO) {
    filtro.$and = [{
      $or: [
        { sedeOrigen: MONASTERIO },
        { fechaEnvioMonasterio: { $ne: null } }
      ]
    }];
  }

// =====================================================
// FILTRO POR LUGAR DE ENTREGA
// =====================================================
const lugarEntrega=textoPedido(req.query.lugarEntrega,50).toUpperCase();

if(lugarEntrega){
  if(!["RUBIO","SAN CRISTÓBAL"].includes(lugarEntrega)){
    throw fallo(400,"Lugar de entrega inválido.");
  }
  if(lugarEntrega==="RUBIO"){
    filtro.lugarEntrega="RUBIO";
  }else{
    filtro.$and=[...(filtro.$and||[]),{
      $or:[
        {lugarEntrega:"SAN CRISTÓBAL"},
        {lugarEntrega:null},
        {lugarEntrega:""}
      ]
    }];
  }
}

    // -----------------------------------------
    // FILTRO POR CATEGORÍA
    // -----------------------------------------

    const categoria = textoPedido(
      req.query.categoria,
      50
    ).toUpperCase();

    if (categoria) {

      if (!CATEGORIAS.includes(categoria)) {

        throw fallo(
          400,
          "Categoría inválida."
        );

      }

      filtro["articulos.categoria"] =
        categoria;

    }

    // -----------------------------------------
    // FILTRO POR ESTADO
    // -----------------------------------------

    const estado = textoPedido(
      req.query.estado,
      50
    ).toUpperCase();

    const estadosPermitidos =
      Pedido.schema.path("estado").enumValues;

    if(estado==="PENDIENTES_FACTURAR"){
      const candidatos=(await Pedido.find({
        estado:{$ne:"CANCELADO"},
        "articulos.cantidadEntregada":{$gt:0}
      }).select("articulos.productoId articulos.cantidad articulos.cantidadEntregada articulos.codigo articulos.descripcion lugarEntrega sedeOrigen estado").lean())
        .filter(p=>(entregaDirectaRubio(p)?MONASTERIO:TIENDITA)===sede);
      const datos=await facturacionPedidos(candidatos);
      filtro._id={
        $in:candidatos.filter(p=>
          datos.get(String(p._id))?.pendientes.length
        ).map(p=>p._id)
      };
    }else if(estado==="ACTIVOS"){

      filtro.estado = {
        $nin: ESTADOS_FINALIZADOS
      };

    } else if (estado === "FINALIZADOS") {

      filtro.estado = {
        $in: ESTADOS_FINALIZADOS
      };

    } else if (
      estado &&
      estado !== "TODOS"
    ) {

      if (!estadosPermitidos.includes(estado)) {

        throw fallo(
          400,
          "Estado de pedido inválido."
        );

      }

      filtro.estado = estado;

    }

    // -----------------------------------------
    // FILTRO POR FECHAS DE ENTREGA
    // -----------------------------------------

    const desde = req.query.desde;
    const hasta = req.query.hasta;

    if (desde || hasta) {

      filtro.fechaEntrega = {};

      if (desde) {

        filtro.fechaEntrega.$gte =
          fechaHoraVenezuela(
            desde,
            "00:00"
          );

      }

      if (hasta) {

        const ultimoDia =
          fechaHoraVenezuela(
            hasta,
            "00:00"
          );

        filtro.fechaEntrega.$lt =
          new Date(
            ultimoDia.getTime() + 86400000
          );

      }

      if (
        filtro.fechaEntrega.$gte &&
        filtro.fechaEntrega.$lt &&
        filtro.fechaEntrega.$gte >=
          filtro.fechaEntrega.$lt
      ) {

        throw fallo(
          400,
          "El rango de fechas no es válido."
        );

      }

    }

    // -----------------------------------------
    // BUSCAR POR CLIENTE, TELÉFONO O NÚMERO
    // -----------------------------------------

    const buscar = textoPedido(
      req.query.buscar,
      200
    );

    if (buscar) {

      const textoSeguro = buscar.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
      );

      filtro.$or = [

        {
          cliente: {
            $regex: textoSeguro,
            $options: "i"
          }
        },

        {
          telefono: {
            $regex: textoSeguro,
            $options: "i"
          }
        }

      ];

      const numeroTexto = buscar
        .replace(/^PED-/i, "")
        .trim();

      if (/^\d+$/.test(numeroTexto)) {

        const numero = Number(numeroTexto);

        if (
          Number.isSafeInteger(numero) &&
          numero > 0
        ) {

          filtro.$or.push({
            numero
          });

        }

      }

    }

    // -----------------------------------------
    // PAGINACIÓN
    // -----------------------------------------

    const pagina = Number(
      req.query.pagina ?? 1
    );

    const limite = Number(
      req.query.limite ?? 50
    );

    if (
      !Number.isSafeInteger(pagina) ||
      pagina < 1 ||
      !Number.isSafeInteger(limite) ||
      limite < 1 ||
      limite > 100 ||
      !Number.isSafeInteger(
        (pagina - 1) * limite
      )
    ) {

      throw fallo(
        400,
        "Paginación inválida."
      );

    }

    // -----------------------------------------
    // CONSULTAR Y ORDENAR
    // -----------------------------------------

    const [pedidos, total] =
      await Promise.all([

        Pedido.find(filtro)

          .select("-historial")

          .sort({
            fechaEntrega: 1,
            numero: 1
          })

          .skip(
            (pagina - 1) * limite
          )

          .limit(limite)

          .lean(),

        Pedido.countDocuments(filtro)

      ]);

    const facturacion=await facturacionPedidos(
      pedidos.filter(p=>
        (entregaDirectaRubio(p)?MONASTERIO:TIENDITA)===sede
      )
    );

    return res.json({

      ok: true,

      sede,

      total,

      pagina,

      limite,

      totalPaginas:
        Math.ceil(total / limite),

      pedidos:pedidos.map(pedido=>({
        ...pedidoParaConsulta(pedido),
        facturacion:facturacion.get(String(pedido._id))||null
      }))

    });

  } catch (error) {

    return responderErrorPedido(
      res,
      error
    );

  }

}

// =============================================
// CONSULTAR DETALLE DE UN PEDIDO
// =============================================

export async function consultarPedido(
  req,
  res
) {
  try {
    const sede = req.query.sede;
    comprobarAcceso(req, sede);
    const pedido =
      await obtenerPedidoInterno(
        req.params.id
      );
    if (sede === MONASTERIO &&
      pedido.sedeOrigen !== MONASTERIO &&
      !pedido.fechaEnvioMonasterio) {
    throw fallo(404, "El pedido no está disponible.");
  }

    // -----------------------------------------
    // CONSULTAR HISTORIAL DE ENVÍOS
    // -----------------------------------------

    const envios = await EnvioPedido.find({

      pedidoId: pedido._id

    })

      .sort({
        numeroEnvio: 1
      })

      .lean();

    const enviosPreparados = envios.map(
      envio => ({

        ...envio,

        fechaEnvioTexto:
          mostrarFechaPedido(
            envio.fechaEnvio
          ),

        fechaRecepcionTexto:
          mostrarFechaPedido(
            envio.fechaRecepcion
          ),

        fotografiasEnvio:
          fotografiasParaConsulta(
            envio.fotografiasEnvio
          ),

        fotografiasRecepcion:
          fotografiasParaConsulta(
            envio.fotografiasRecepcion
          )

      })
    );

    return res.json({

      ok: true,

      pedido:{
        ...pedidoParaConsulta(pedido,true),
        facturacion:(entregaDirectaRubio(pedido)?MONASTERIO:TIENDITA)===sede
          ?await facturacionPedido(pedido)
          :null
      },

      envios: enviosPreparados

    });

  } catch (error) {

    return responderErrorPedido(
      res,
      error
    );

  }

}
// =============================================
// MODIFICAR PEDIDO SIN ENVIAR
// =============================================

export async function modificarPedido(req, res) {
  try {
    const sede = sedeOperacionPedido(req);
    const responsable = responsablePedido(req, sede);
    const datos = req.body || {};
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarOrigenPedido(pedido, sede);
      comprobarPedidoSinEnviar(pedido);
      // CONTROL DE REVISIONES
      if (!Number.isSafeInteger(datos.revision) || datos.revision !== pedido.revision) {
        throw fallo(409, "El pedido fue modificado. Actualice la información antes de continuar.");
      }
      const anterior = {
        clienteId: pedido.clienteId,
        cliente: pedido.cliente,
        telefono: pedido.telefono,
        fechaEntrega: pedido.fechaEntrega,
        lugarEntrega: pedido.lugarEntrega || "SAN CRISTÓBAL",
        observaciones: pedido.observaciones,
        articulos: pedido.articulos.map(a => a.toObject())
      };
      // DATOS DEL CLIENTE
      if (datos.clienteId !== undefined) {
        const datosCliente = await prepararClientePedido({
          clienteId: datos.clienteId,
          cliente: datos.cliente ?? pedido.cliente,
          telefono: datos.telefono
        }, session);
        pedido.clienteId = datosCliente.clienteId;
        pedido.cliente = datosCliente.cliente;
        pedido.telefono = datosCliente.telefono;
      } else {
        if (datos.cliente !== undefined) {
          if (pedido.clienteId) {
            const nombre = textoPedido(datos.cliente, 200, true);
            if (nombre !== pedido.cliente) {
              throw fallo(400, "Seleccione otro cliente o cambie a cliente ocasional.");
            }
          } else {
            pedido.cliente = textoPedido(datos.cliente, 200, true);
          }
        }
        if (datos.telefono !== undefined) {
          pedido.telefono = textoPedido(datos.telefono, 50);
        }
      }
      // FECHA Y HORA DE ENTREGA
      if (datos.fechaEntrega !== undefined || datos.horaEntrega !== undefined) {
        const fechaEntrega = fechaHoraVenezuela(datos.fechaEntrega, datos.horaEntrega);
        if (fechaEntrega.getTime() <= Date.now()) {
          throw fallo(400, "La fecha y hora de entrega deben ser posteriores al momento actual.");
        }
        pedido.fechaEntrega = fechaEntrega;
      }
      // LUGAR DE ENTREGA
      if (datos.lugarEntrega !== undefined) {
        pedido.lugarEntrega = validarLugarEntrega(datos.lugarEntrega);
      }
      // OBSERVACIONES
      if (datos.observaciones !== undefined) {
        pedido.observaciones = textoPedido(datos.observaciones, 3000);
      }
      // MODIFICAR ARTÍCULOS
      if (datos.articulos !== undefined) {
        const nuevosArticulos = await prepararArticulosPedido(datos.articulos,session,sede);
        const identificadores = new Set();
        for (let i = 0; i < nuevosArticulos.length; i++) {
          const datosArticulo = datos.articulos[i];
          const nuevo = nuevosArticulos[i];
          if (datosArticulo._id) {
            validarIdPedido(datosArticulo._id);
            const id = String(datosArticulo._id);
            if (identificadores.has(id)) {
              throw fallo(400, "Hay artículos duplicados.");
            }
            identificadores.add(id);
            const existente = buscarArticuloPedido(pedido, id);
            if (String(existente.productoId) !== String(nuevo.productoId)) {
              throw fallo(400, "Para cambiar el producto, elimine la fila y agregue otra.");
            }
            nuevo._id = existente._id;
            nuevo.fotografias = existente.fotografias.map(foto => foto.toObject());
          }
        }
        // PROTEGER ARTÍCULOS CON FOTOGRAFÍAS
        for (const existente of pedido.articulos) {
          if (!identificadores.has(String(existente._id)) && existente.fotografias.length > 0) {
            throw fallo(409, `Retire primero las fotografías de ${existente.descripcion} antes de eliminar el artículo.`);
          }
        }
        if (pedido.fotografias.length > 0 &&
            !nuevosArticulos.some(a => ["ORNAMENTOS", "MANUALIDADES"].includes(a.categoria))) {
          throw fallo(409, "Retire primero las fotografías generales del pedido.");
        }
        pedido.articulos = nuevosArticulos;
      }

      // PROTEGER LOS DATOS COMERCIALES DE PEDIDOS FACTURADOS
      const facturacion=await facturacionPedido(pedido,session);
      if(facturacion.facturas.length){
        const firmaArticulos=articulos=>articulos
          .map(a=>`${a.productoId}:${a.cantidad}`)
          .sort()
          .join("|");

        if(
          String(anterior.clienteId||"")!==String(pedido.clienteId||"")||
          anterior.cliente!==pedido.cliente||
          anterior.lugarEntrega!==pedido.lugarEntrega||
          firmaArticulos(anterior.articulos)!==firmaArticulos(pedido.articulos)
        ){
          throw fallo(409,"El pedido tiene una factura vinculada. Los cambios de cliente, lugar o cantidades requieren revisión administrativa.");
        }
      }

      // ACTUALIZAR REVISIÓN E HISTORIAL
      pedido.revision += 1;
      if (sede === MONASTERIO) {
        pedido.revisionConfirmadaMonasterio = pedido.revision;
        pedido.modificacionPendiente = false;
      }
      registrarHistorialPedido(pedido, {
        accion: "MODIFICACION_BORRADOR",
        sede,
        responsable,
        estadoAnterior: pedido.estado,
        estadoNuevo: pedido.estado,
        observaciones: sede === MONASTERIO
          ? "Pedido modificado en el Monasterio."
          : "Pedido modificado antes de su envío.",
        cambios: {
          anterior,
          nuevo: {
            clienteId: pedido.clienteId,
            cliente: pedido.cliente,
            telefono: pedido.telefono,
            fechaEntrega: pedido.fechaEntrega,
            lugarEntrega: pedido.lugarEntrega || "SAN CRISTÓBAL",
            observaciones: pedido.observaciones,
            articulos: pedido.articulos.map(a => a.toObject())
          }
        }
      });
      await pedido.save({ session });
      return pedido.toObject();
    });
    return res.json({
      ok: true,
      mensaje: "Pedido actualizado correctamente.",
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}


// =============================================
// ENVIAR PEDIDO AL MONASTERIO
// =============================================

export async function enviarPedidoMonasterio(req, res) {
  try {
    const responsable = responsablePedido(req, TIENDITA);
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarOrigenPedido(pedido, TIENDITA);
      comprobarPedidoSinEnviar(pedido);
      if (!Number.isSafeInteger(req.body?.revision) ||
          req.body.revision !== pedido.revision) {
        throw fallo(409, "El pedido fue modificado. Actualice la información antes de enviarlo.");
      }
      if (pedido.fechaEntrega.getTime() <= Date.now()) {
        throw fallo(400, "La fecha de entrega está vencida. Actualícela antes de enviar el pedido.");
      }
      validarArticulosParaEnvio(pedido);
      pedido.fechaEnvioMonasterio = new Date();
      pedido.responsableEnvioMonasterio = responsable;
      pedido.revisionConfirmadaMonasterio = 0;
      pedido.modificacionPendiente = false;
      const estados = actualizarEstadoPedido(pedido);
      registrarHistorialPedido(pedido, {
        accion: "ENVIO_AL_MONASTERIO",
        sede: TIENDITA,
        responsable,
        ...estados,
        observaciones: "Pedido enviado al Monasterio. Pendiente de confirmar recepción."
      });
      await pedido.save({ session });
      return pedido.toObject();
    });
    return res.json({
      ok: true,
      mensaje: "Pedido enviado correctamente al Monasterio.",
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =============================================
// LOCALIZAR FOTOGRAFÍAS DEL PEDIDO
// =============================================
function validarFotografiasReferencia(pedido, articuloId) {
  const permitidas = ["ORNAMENTOS", "MANUALIDADES"];
  if (articuloId) {
    const articulo = buscarArticuloPedido(pedido, articuloId);
    if (!permitidas.includes(articulo.categoria)) {
      throw fallo(400, "Esta categoría no admite fotografías de referencia.");
    }
  } else if (!pedido.articulos.some(a => permitidas.includes(a.categoria))) {
    throw fallo(400, "Solo los ornamentos y manualidades admiten fotografías de referencia.");
  }
}

function destinoFotografias(
  pedido,
  articuloId
) {
  if (!articuloId) {
    return pedido;
  }
  return buscarArticuloPedido(
    pedido,
    articuloId
  );
}

// =============================================
// AGREGAR FOTOGRAFÍAS DE REFERENCIA
// =============================================

export async function agregarFotografiasPedido(req, res) {
  let fotografias = [];
  let guardado = false;
  let guardadoIncierto = false;
  try {
    const sede = sedeOperacionPedido(req);
    const responsable = responsablePedido(req, sede);
    const articuloId = textoPedido(req.body?.articuloId, 24);
    const descripcion = textoPedido(req.body?.descripcion, 500);
    const archivos = req.files || [];
    if (!archivos.length) {
      throw fallo(400, "Debe seleccionar al menos una fotografía.");
    }
    // COMPROBAR PEDIDO ANTES DE SUBIR
    const existente = await obtenerPedidoInterno(req.params.id);
    comprobarOrigenPedido(existente, sede);
    comprobarPedidoSinEnviar(existente);
    validarFotografiasReferencia(existente, articuloId);
    const destinoInicial = destinoFotografias(existente, articuloId);
    if (destinoInicial.fotografias.length + archivos.length > 20) {
      throw fallo(400, "Puede conservar hasta 20 fotografías por pedido general o artículo.");
    }
    // GUARDAR EN CLOUDINARY
    fotografias = await guardarFotografiasPedido(archivos, "REFERENCIA", responsable);
    for (const foto of fotografias) {
      foto.descripcion = descripcion;
    }
    // REGISTRAR EN MONGODB
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarOrigenPedido(pedido, sede);
      comprobarPedidoSinEnviar(pedido);
      validarFotografiasReferencia(pedido, articuloId);
      const destino = destinoFotografias(pedido, articuloId);
      if (destino.fotografias.length + fotografias.length > 20) {
        throw fallo(409, "Se alcanzó el límite de fotografías.");
      }
      destino.fotografias.push(...fotografias);
      pedido.revision += 1;
      if (sede === MONASTERIO) {
        pedido.revisionConfirmadaMonasterio = pedido.revision;
        pedido.modificacionPendiente = false;
      }
      registrarHistorialPedido(pedido, {
        accion: "AGREGAR_FOTOGRAFIAS",
        sede,
        responsable,
        estadoAnterior: pedido.estado,
        estadoNuevo: pedido.estado,
        observaciones: `Se agregaron ${fotografias.length} fotografías de referencia.`,
        cambios: {
          articuloId: articuloId || null,
          cantidad: fotografias.length
        }
      });
      await pedido.save({ session });
      return pedido.toObject();
    });
    guardado = true;
    return res.json({
      ok: true,
      mensaje: "Fotografías guardadas correctamente.",
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    guardadoIncierto = error.hasErrorLabel?.("UnknownTransactionCommitResult") === true;
    // PROTEGER FOTOGRAFÍAS ANTE CONFIRMACIÓN INCIERTA
    if (!guardado && !guardadoIncierto && fotografias.length) {
      await eliminarFotografiasPedido(fotografias);
    }
    if (guardadoIncierto) {
      console.error("Confirmación incierta de fotografías:", req.params.id);
    }
    return responderErrorPedido(res, error);
  }
}

// =============================================
// RETIRAR FOTOGRAFÍA DE REFERENCIA
// =============================================

export async function retirarFotografiaPedido(req, res) {
  try {
    const sede = sedeOperacionPedido(req);
    const responsable = responsablePedido(req, sede);
    const articuloId = textoPedido(req.body?.articuloId, 24);
    const fotografiaId = validarIdPedido(req.params.fotografiaId);
    // RETIRAR REFERENCIA DE MONGODB
    const resultado = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarOrigenPedido(pedido, sede);
      comprobarPedidoSinEnviar(pedido);
      const destino = destinoFotografias(pedido, articuloId);
      const fotografia = destino.fotografias.id(fotografiaId);
      if (!fotografia) {
        throw fallo(404, "No se encontró la fotografía.");
      }
      const retirada = fotografia.toObject();
      destino.fotografias.pull(fotografiaId);
      pedido.revision += 1;
      if (sede === MONASTERIO) {
        pedido.revisionConfirmadaMonasterio = pedido.revision;
        pedido.modificacionPendiente = false;
      }
      registrarHistorialPedido(pedido, {
        accion: "RETIRAR_FOTOGRAFIA",
        sede,
        responsable,
        estadoAnterior: pedido.estado,
        estadoNuevo: pedido.estado,
        observaciones: "Se retiró una fotografía de referencia.",
        cambios: {
          articuloId: articuloId || null,
          fotografiaId,
          nombreOriginal: retirada.nombreOriginal
        }
      });
      await pedido.save({ session });
      return {
        pedido: pedido.toObject(),
        fotografia: retirada
      };
    });
    // ELIMINAR ARCHIVO DE CLOUDINARY
    const errores = await eliminarFotografiasPedido([resultado.fotografia]);
    return res.json({
      ok: true,
      mensaje: "Fotografía retirada del pedido.",
      advertencia: errores.length
        ? "La eliminación del archivo en la nube requiere revisión."
        : "",
      pedido: pedidoParaConsulta(resultado.pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =============================================
// CONFIRMAR RECEPCIÓN EN EL MONASTERIO
// =============================================

export async function recibirPedidoMonasterio(req, res) {
  try {
    const responsable = responsablePedido(req, MONASTERIO);
    const observaciones = textoPedido(req.body?.observaciones, 2000);
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarPedidoActivo(pedido);
      if (pedido.sedeOrigen === MONASTERIO) {
        throw fallo(409, "Los pedidos propios del Monasterio no requieren recepción.");
      }
      if (pedido.estado !== "ENVIADO_MONASTERIO" ||
          !pedido.fechaEnvioMonasterio || pedido.fechaRecepcionMonasterio) {
        throw fallo(409, "El pedido no está pendiente de recepción.");
      }
      if (!Number.isSafeInteger(req.body?.revision) ||
          req.body.revision !== pedido.revision) {
        throw fallo(409, "El pedido fue actualizado. Consulte nuevamente su contenido.");
      }
      pedido.fechaRecepcionMonasterio = new Date();
      pedido.responsableRecepcionMonasterio = responsable;
      pedido.revisionConfirmadaMonasterio = pedido.revision;
      pedido.modificacionPendiente = false;
      const estados = actualizarEstadoPedido(pedido);
      registrarHistorialPedido(pedido, {
        accion: "RECEPCION_MONASTERIO",
        sede: MONASTERIO,
        responsable,
        ...estados,
        observaciones: observaciones || "Pedido recibido y confirmado por el Monasterio."
      });
      await pedido.save({ session });
      return pedido.toObject();
    });
    return res.json({
      ok: true,
      mensaje: "Recepción del pedido confirmada correctamente.",
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =============================================
// INICIAR ELABORACIÓN DEL PEDIDO
// =============================================

export async function iniciarElaboracionPedido(
  req,
  res
) {

  try {

    const responsable = responsablePedido(
      req,
      MONASTERIO
    );

    const observaciones = textoPedido(
      req.body?.observaciones,
      2000
    );

    const pedido = await transaccionPedido(

      async session => {

        const pedido =
          await obtenerPedidoInterno(
            req.params.id,
            session
          );

        comprobarPedidoActivo(pedido);

        // -------------------------------------
        // COMPROBAR RECEPCIÓN
        // -------------------------------------

        if (
          !pedido.fechaRecepcionMonasterio
        ) {

          throw fallo(
            409,
            "Debe confirmar primero la recepción " +
            "del pedido."
          );

        }

        if (
          pedido.modificacionPendiente ||
          pedido.revisionConfirmadaMonasterio !==
            pedido.revision
        ) {

          throw fallo(
            409,
            "El pedido tiene modificaciones " +
            "pendientes de confirmar."
          );

        }

        if (
          pedido.estado !==
            "RECIBIDO_MONASTERIO" ||
          pedido.fechaInicioElaboracion
        ) {

          throw fallo(
            409,
            "El pedido ya inició su elaboración " +
            "o se encuentra en otra etapa."
          );

        }

        // -------------------------------------
        // REGISTRAR INICIO DE ELABORACIÓN
        // -------------------------------------

        pedido.fechaInicioElaboracion =
          new Date();

        const estados =
          actualizarEstadoPedido(pedido);

        registrarHistorialPedido(

          pedido,

          {

            accion: "INICIO_ELABORACION",

            sede: MONASTERIO,

            responsable,

            ...estados,

            observaciones:
              observaciones ||
              "Se inició la elaboración del pedido."

          }

        );

        await pedido.save({
          session
        });

        return pedido.toObject();

      }

    );

    return res.json({

      ok: true,

      mensaje:
        "El pedido se encuentra en elaboración.",

      pedido: pedidoParaConsulta(
        pedido,
        true
      )

    });

  } catch (error) {

    return responderErrorPedido(
      res,
      error
    );

  }

}
// =============================================
// REGISTRAR CANTIDADES PREPARADAS
// =============================================

export async function registrarPreparacionPedido(
  req,
  res
) {

  try {

    const responsable = responsablePedido(
      req,
      MONASTERIO
    );

    const datos = req.body || {};

    const observaciones = textoPedido(
      datos.observaciones,
      2000
    );

    if (
      !Array.isArray(datos.articulos) ||
      !datos.articulos.length ||
      datos.articulos.length > 100
    ) {

      throw fallo(
        400,
        "Debe indicar los artículos preparados."
      );

    }

    const pedido = await transaccionPedido(

      async session => {

        const pedido =
          await obtenerPedidoInterno(
            req.params.id,
            session
          );

        comprobarPedidoActivo(pedido);

        // -------------------------------------
        // COMPROBAR RECEPCIÓN Y ELABORACIÓN
        // -------------------------------------

        if (!pedido.fechaRecepcionMonasterio) {

          throw fallo(
            409,
            "Debe confirmar primero la recepción."
          );

        }

        if (!pedido.fechaInicioElaboracion) {

          throw fallo(
            409,
            "Debe iniciar primero la elaboración."
          );

        }

        if (
          pedido.modificacionPendiente ||
          pedido.revisionConfirmadaMonasterio !==
            pedido.revision
        ) {

          throw fallo(
            409,
            "Existen modificaciones pendientes " +
            "de confirmar."
          );

        }

        // Evitar registrar cantidades desde
        // una consulta desactualizada.

        if (
          !Number.isSafeInteger(datos.version) ||
          datos.version !== pedido.__v
        ) {

          throw fallo(
            409,
            "El pedido fue actualizado. " +
            "Consulte nuevamente las cantidades."
          );

        }

        const identificadores = new Set();

        const cambios = [];

        // -------------------------------------
        // ACTUALIZAR ARTÍCULOS PREPARADOS
        // -------------------------------------

        for (const datosArticulo of datos.articulos) {

          if (
            !datosArticulo ||
            typeof datosArticulo !== "object" ||
            Array.isArray(datosArticulo)
          ) {

            throw fallo(
              400,
              "Los datos del artículo son inválidos."
            );

          }

          const articuloId = validarIdPedido(
            datosArticulo.articuloId
          );

          const clave = String(articuloId);

          if (identificadores.has(clave)) {

            throw fallo(
              400,
              "No puede repetir un artículo."
            );

          }

          identificadores.add(clave);

          const articulo =
            buscarArticuloPedido(
              pedido,
              articuloId
            );

          const cantidad = cantidadPedido(
            datosArticulo.cantidad
          );

          const anterior =
            articulo.cantidadPreparada;

          const nuevaCantidad =
            redondearCantidad(
              anterior + cantidad
            );

          if (
            nuevaCantidad > articulo.cantidad
          ) {

            throw fallo(

              409,

              `La cantidad preparada de ` +
              `${articulo.descripcion} supera ` +
              "la cantidad solicitada."

            );

          }

          articulo.cantidadPreparada =
            nuevaCantidad;

          validarCantidadesArticulo(
            articulo
          );

          cambios.push({

            articuloId: articulo._id,

            producto: articulo.descripcion,

            cantidadAnterior: anterior,

            cantidadAgregada: cantidad,

            cantidadPreparada: nuevaCantidad,

            cantidadSolicitada:
              articulo.cantidad

          });

        }

        // -------------------------------------
        // COMPROBAR PREPARACIÓN COMPLETA
        // -------------------------------------

        const preparacionCompleta =
          pedido.articulos.every(

            articulo =>
              articulo.cantidadPreparada ===
              articulo.cantidad

          );

        if (
          preparacionCompleta &&
          !pedido.fechaPreparacionCompleta
        ) {

          pedido.fechaPreparacionCompleta =
            new Date();

        }

        // -------------------------------------
        // ACTUALIZAR ESTADO
        // -------------------------------------

        const estados =
          actualizarEstadoPedido(pedido);

        registrarHistorialPedido(

          pedido,

          {

            accion: preparacionCompleta
              ? "PREPARACION_COMPLETA"
              : "PREPARACION_PARCIAL",

            sede: MONASTERIO,

            responsable,

            ...estados,

            observaciones:
              observaciones ||
              (
                preparacionCompleta
                  ? "Todos los artículos están preparados."
                  : "Se registró una preparación parcial."
              ),

            cambios

          }

        );

        await pedido.save({
          session
        });

        return pedido.toObject();

      }

    );

    const completo =
      pedido.articulos.every(

        articulo =>
          articulo.cantidadPreparada ===
          articulo.cantidad

      );

    return res.json({

      ok: true,

      mensaje: completo

        ? "Todos los artículos del pedido " +
          "están preparados."

        : "Preparación parcial registrada " +
          "correctamente.",

      preparacionCompleta: completo,

      pedido: pedidoParaConsulta(
        pedido,
        true
      )

    });

  } catch (error) {

    return responderErrorPedido(
      res,
      error
    );

  }

}
// =============================================
// VALIDAR CONDICIONES PARA DESPACHAR
// =============================================

function comprobarDespachoPedido(pedido, version) {
  comprobarPedidoActivo(pedido);
  if (pedido.sedeOrigen !== MONASTERIO && !pedido.fechaRecepcionMonasterio) {
    throw fallo(409, "Debe confirmar la recepción del pedido.");
  }
  if (pedido.modificacionPendiente ||
      pedido.revisionConfirmadaMonasterio !== pedido.revision) {
    throw fallo(409, "Existen modificaciones pendientes de confirmar.");
  }
  if (!Number.isSafeInteger(version) || version !== pedido.__v) {
    throw fallo(409, "El pedido fue actualizado. Consulte nuevamente las cantidades.");
  }
}

// =============================================
// PREPARAR ARTÍCULOS DEL DESPACHO
// =============================================

function prepararArticulosDespacho(pedido,datos) {
  if (entregaDirectaRubio(pedido)) {
    throw fallo(409,"Este pedido se entrega directamente al cliente en Rubio.");
  }
  if (!Array.isArray(datos)||!datos.length||datos.length>100) {
    throw fallo(400,"Debe seleccionar los artículos a despachar.");
  }
  const identificadores=new Set();
  const articulos=[];
  for (const dato of datos) {
    if (!dato||typeof dato!=="object"||Array.isArray(dato)) {
      throw fallo(400,"Artículo de despacho inválido.");
    }
    const articuloId=validarIdPedido(dato.articuloId);
    const clave=String(articuloId);
    if (identificadores.has(clave)) {
      throw fallo(400,"No puede repetir un artículo en el envío.");
    }
    identificadores.add(clave);
    const articulo=buscarArticuloPedido(pedido,articuloId);
    const cantidad=cantidadPedido(dato.cantidad);
    const pendienteDespacho=redondearCantidad(articulo.cantidad-articulo.cantidadEnviada);
    if (cantidad>pendienteDespacho) {
      throw fallo(409,`Solo puede despachar ${pendienteDespacho} de ${articulo.descripcion}.`);
    }
    articulos.push({
      articuloPedidoId:articulo._id,
      productoId:articulo.productoId,
      codigo:articulo.codigo,
      descripcion:articulo.descripcion,
      medida:articulo.medida,
      cantidadEnviada:cantidad,
      cantidadRecibida:0,
      observacionesEnvio:textoPedido(dato.observaciones,1000),
      observacionesRecepcion:""
    });
  }
  return articulos;
}

// =============================================
// DESPACHAR PEDIDO HACIA LA TIENDITA
// =============================================

export async function despacharPedidoTiendita(
  req,
  res
) {
  let fotografias = [];
  let guardado = false;
  try {
    const responsable = responsablePedido(
      req,
      MONASTERIO
    );
    const datos = req.body || {};
    const observaciones = textoPedido(
      datos.observaciones,
      2000
    );

    // Los datos llegan mediante FormData
    // porque incluyen fotografías.
    const versionTexto = String(
      datos.version ?? ""
    );
    if (!/^\d+$/.test(versionTexto)) {
      throw fallo(
        400,
        "Versión del pedido inválida."
      );
    }
    const version = Number(versionTexto);
    let datosArticulos;
    try {
      datosArticulos =
        typeof datos.articulos === "string"
          ? JSON.parse(datos.articulos)
          : datos.articulos;
    } catch {
      throw fallo(
        400,
        "No se pudieron interpretar los artículos."
      );
    }

    // -----------------------------------------
    // FOTOGRAFÍAS OBLIGATORIAS
    // -----------------------------------------
    const archivos = req.files || [];
    if (!archivos.length&&!req[ENVIO_UNIFICADO]?.fotografias?.length) {
      throw fallo(
        400,
        "Debe adjuntar al menos una fotografía " +
        "de los productos que está despachando."
      );
    }

    // -----------------------------------------
    // VALIDAR ANTES DE SUBIR LAS FOTOGRAFÍAS
    // -----------------------------------------
    const existente =
      await obtenerPedidoInterno(
        req.params.id,req[ENVIO_UNIFICADO]?.session
      );
    comprobarDespachoPedido(
      existente,
      version
    );
    prepararArticulosDespacho(
      existente,
      datosArticulos
    );

    // -----------------------------------------
    // ALMACENAR FOTOGRAFÍAS
    // -----------------------------------------
    fotografias =req[ENVIO_UNIFICADO]?.fotografias||
      await guardarFotografiasPedido(
        archivos,
        "DESPACHO",
        responsable
      );

    // -----------------------------------------
    // REGISTRAR ENVÍO MEDIANTE TRANSACCIÓN
    // -----------------------------------------
    const resultado = await transaccionPedido(
      async session => {
        const pedido =
          await obtenerPedidoInterno(
            req.params.id,
            session
          );
        comprobarDespachoPedido(
          pedido,
          version
        );
        const articulosEnvio =
          prepararArticulosDespacho(
            pedido,
            datosArticulos
          );
        const fechaEnvio=fechaOperacionPedido(req,datos.fechaEnvio,datos.horaEnvio);
          if(fechaEnvio<pedido.fechaPedido)throw fallo(400,"El despacho no puede ser anterior al pedido.");
          if(datos.fechaEnvio!==undefined){
          await bloquearFechasPedido([{fecha:diaRealPedido(fechaEnvio),sede:MONASTERIO}],session);
        }

        // -------------------------------------
        // NUMERACIÓN DE ENVÍOS DEL PEDIDO
        // -------------------------------------
        const ultimoEnvio =
          await EnvioPedido.findOne({
            pedidoId: pedido._id
          })
            .sort({
              numeroEnvio: -1
            })
            .session(session)
            .lean();
        const numeroEnvio =
          (ultimoEnvio?.numeroEnvio || 0) + 1;

        // -------------------------------------
        // ACTUALIZAR CANTIDADES ENVIADAS
        // -------------------------------------
        for (
          const articuloEnvio of articulosEnvio
        ) {
          const articulo =
            buscarArticuloPedido(
              pedido,
              articuloEnvio.articuloPedidoId
            );
          articulo.cantidadEnviada = redondearCantidad(
          articulo.cantidadEnviada +
          articuloEnvio.cantidadEnviada
          );

          articulo.cantidadPreparada = Math.max(
          articulo.cantidadPreparada,
          articulo.cantidadEnviada
          );
          validarCantidadesArticulo(articulo);
        }

        // -------------------------------------
        // DETERMINAR TIPO DE ENVÍO
        // -------------------------------------

        const envioCompleto =
          pedido.articulos.every(

            articulo =>
              articulo.cantidadEnviada ===
              articulo.cantidad

          );

        const tipoEnvio = envioCompleto

          ? "COMPLETO"

          : "PARCIAL";

        // -------------------------------------
        // CREAR REGISTRO DEL ENVÍO
        // -------------------------------------

        const envio = new EnvioPedido({

          pedidoId: pedido._id,
          ...(req[ENVIO_UNIFICADO]?{envioUnificadoId:req[ENVIO_UNIFICADO].id}:{}),

          numeroPedido: pedido.numero,

          numeroEnvio,

          sedeOrigen: MONASTERIO,

          sedeDestino: TIENDITA,

          tipoEnvio,

          articulos: articulosEnvio,

          fechaEnvio,

          responsableEnvio: responsable,

          fotografiasEnvio: fotografias,

          observacionesEnvio: observaciones,

          estado: "ENVIADO"

        });

        await envio.save({
          session
        });

        // -------------------------------------
        // ACTUALIZAR PEDIDO PRINCIPAL
        // -------------------------------------

        await actualizarFechasDespachos(pedido,session);

        const estados =
          actualizarEstadoPedido(pedido);

        registrarHistorialPedido(

          pedido,

          {

            accion: envioCompleto

              ? "DESPACHO_COMPLETO"

              : "DESPACHO_PARCIAL",

            sede: MONASTERIO,

            responsable,

            ...estados,

            observaciones:

              observaciones ||

              `Despacho N.º ${numeroEnvio} ` +
              "enviado hacia la Tiendita.",

            cambios: {

              envioId: envio._id,

              numeroEnvio,

              tipoEnvio,

              articulos: articulosEnvio,

              cantidadFotografias:
                fotografias.length

            }

          }

        );

        await pedido.save({
          session
        });

        return {

          pedido: pedido.toObject(),

          envio: envio.toObject()

        };

      },req[ENVIO_UNIFICADO]?.session

    );

    guardado = true;

    return res.status(201).json({

      ok: true,

      mensaje:

        resultado.envio.tipoEnvio === "COMPLETO"

          ? "Se completó el despacho del pedido " +
            "hacia la Tiendita."

          : "Despacho parcial registrado " +
            "correctamente.",

      pedido: pedidoParaConsulta(
        resultado.pedido,
        true
      ),

      envio: {

        ...resultado.envio,

        fechaEnvioTexto:
          mostrarFechaPedido(
            resultado.envio.fechaEnvio
          ),

        fotografiasEnvio:
          fotografiasParaConsulta(
            resultado.envio.fotografiasEnvio
          )

      }

    });

  } catch (error) {
    if(req[ENVIO_UNIFICADO])throw error;

    const guardadoIncierto =
      error.hasErrorLabel?.(
        "UnknownTransactionCommitResult"
      ) === true;

    if (
      !guardado &&
      !guardadoIncierto &&
      fotografias.length
    ) {

      await eliminarFotografiasPedido(
        fotografias
      );

    }

    if (guardadoIncierto) {

      console.error(

        "Confirmación incierta del despacho:",

        req.params.id

      );

    }

    return responderErrorPedido(
      res,
      error
    );

  }

}
// =============================================
// VALIDAR ARTÍCULOS RECIBIDOS
// =============================================

function prepararArticulosRecepcion(
  envio,
  datos
) {

  if (
    !Array.isArray(datos) ||
    datos.length !== envio.articulos.length
  ) {

    throw fallo(
      400,
      "Debe verificar todos los artículos del envío."
    );

  }

  const identificadores = new Set();

  const articulos = [];

  for (const dato of datos) {

    if (
      !dato ||
      typeof dato !== "object" ||
      Array.isArray(dato)
    ) {

      throw fallo(
        400,
        "Artículo de recepción inválido."
      );

    }

    const articuloId = validarIdPedido(
      dato.articuloPedidoId
    );

    const clave = String(articuloId);

    if (identificadores.has(clave)) {

      throw fallo(
        400,
        "No puede repetir artículos en la recepción."
      );

    }

    identificadores.add(clave);

    const articulo = envio.articulos.find(

      a =>
        String(a.articuloPedidoId) === clave

    );

    if (!articulo) {

      throw fallo(
        404,
        "El artículo no pertenece a este envío."
      );

    }

    const cantidadRecibida = cantidadPedido(
      dato.cantidadRecibida,
      true
    );

    if (
      cantidadRecibida >
      articulo.cantidadEnviada
    ) {

      throw fallo(

        400,

        `La cantidad recibida de ` +
        `${articulo.descripcion} no puede ` +
        "superar la cantidad enviada."

      );

    }

    const observaciones = textoPedido(
      dato.observaciones,
      1000
    );

    const diferencia = redondearCantidad(

      articulo.cantidadEnviada -
      cantidadRecibida

    );

    if (diferencia > 0 && !observaciones) {

      throw fallo(

        400,

        `Debe explicar la diferencia encontrada ` +
        `en ${articulo.descripcion}.`

      );

    }

    articulos.push({

      articuloPedidoId: articulo.articuloPedidoId,

      descripcion: articulo.descripcion,

      cantidadEnviada:
        articulo.cantidadEnviada,

      cantidadRecibida,

      diferencia,

      observaciones

    });

  }

  return articulos;

}

// =============================================
// COMPROBAR ENVÍO PENDIENTE DE RECEPCIÓN
// =============================================

function comprobarRecepcionTiendita(
  pedido,
  envio,
  version
) {

  comprobarPedidoActivo(pedido);

  if (
    String(envio.pedidoId) !==
    String(pedido._id)
  ) {

    throw fallo(
      404,
      "El envío no pertenece a este pedido."
    );

  }

  if (
    envio.estado !== "ENVIADO" ||
    envio.fechaRecepcion
  ) {

    throw fallo(
      409,
      "Este envío ya fue recibido o cancelado."
    );

  }

  if (
    !Number.isSafeInteger(version) ||
    version !== envio.__v
  ) {

    throw fallo(
      409,
      "El envío fue actualizado. " +
      "Consulte nuevamente su contenido."
    );

  }

}

// AUTORIZACIÓN DE POSIBLES DUPLICIDADES EN RECEPCIÓN
function leerAutorizacionDuplicidad(valor){
  if(valor===undefined)return null;
  let datos=valor;
  if(typeof valor==="string"){
    try{datos=JSON.parse(valor);}
    catch{throw fallo(400,"No se pudo interpretar la autorización de duplicidad.");}
  }
  if(!datos||typeof datos!=="object"||Array.isArray(datos)){
    throw fallo(400,"Autorización de duplicidad inválida.");
  }
  return datos;
}
function resolverDuplicidadesRecepcion(pedido,envio,dia,coincidencias,opciones){
  const decisiones=new Map();
  const autorizacion=opciones.autorizacion;
  if(!coincidencias.length){
    if(autorizacion&&!opciones.regularizacion){
      throw fallo(409,"Las entradas cambiaron desde la revisión. Consulte y confirme nuevamente sin la autorización anterior.");
    }
    return {decisiones,autorizada:null};
  }
  const revision=createHash("sha256").update(JSON.stringify({
    pedidoId:String(pedido._id),
    envioId:String(envio._id),
    version:envio.__v,
    dia,
    coincidencias:[...coincidencias].sort((a,b)=>
      a.articuloPedidoId.localeCompare(b.articuloPedidoId)||a.entradaId.localeCompare(b.entradaId)
    )
  })).digest("hex");
  const advertir=()=>{
    try{advertirDuplicidadEntradaPedido(coincidencias);}
    catch(error){error.revisionDuplicidad=revision;throw error;}
  };
  if(!autorizacion)advertir();
  const autorizada=autorizarDuplicidadEntradaPedido(opciones.req,autorizacion);
  const articulos=new Set(coincidencias.map(c=>c.articuloPedidoId));
  // REGULARIZACIÓN HISTÓRICA
  if(opciones.regularizacion){
    for(const id of articulos)decisiones.set(id,{accion:"GENERAR"});
    return {decisiones,autorizada};
  }
  // COMPROBAR QUE LAS COINCIDENCIAS NO HAYAN CAMBIADO
  if(autorizacion.revision!==revision)advertir();
  if(!Array.isArray(autorizacion.articulos)||autorizacion.articulos.length!==articulos.size){
    throw fallo(400,"Seleccione una decisión para cada artículo con posible duplicidad.");
  }
  const vinculadas=new Set();
  for(const dato of autorizacion.articulos){
    const id=dato?.articuloPedidoId;
    if(!articulos.has(id)||decisiones.has(id)||!["VINCULAR","GENERAR"].includes(dato?.accion)){
      throw fallo(400,"La decisión de duplicidad no corresponde a los artículos revisados.");
    }
    if(dato.accion==="VINCULAR"){
      const entradaId=dato.entradaId;
      if(vinculadas.has(entradaId)||!coincidencias.some(c=>
        c.articuloPedidoId===id&&c.entradaId===entradaId&&c.candidataVinculacion
      )){
        throw fallo(409,"La entrada seleccionada no es compatible o ya fue elegida para otro artículo.");
      }
      vinculadas.add(entradaId);
      decisiones.set(id,{accion:"VINCULAR",entradaId});
    }else{
      decisiones.set(id,{accion:"GENERAR"});
    }
  }
  return {decisiones,autorizada};
}
// VINCULAR SIN GENERAR UN NUEVO MOVIMIENTO NI AUMENTAR EXISTENCIAS
async function vincularEntradaRecepcion(documento,entradaId,producto,recibido,vinculacion,responsable,fecha,motivo,session){
  if(!documento||documento.estado!=="PENDIENTE"||documento.cierre==="S"){
    throw fallo(409,"Reabra el documento de inventario antes de vincular la entrada.");
  }
  const entrada=await Entrada.findOne({
    _id:entradaId,
    productoId:producto._id,
    codigo:producto.codigo,
    sede:TIENDITA,
    fecha,
    observacion:motivo,
    cantidad:recibido.cantidadRecibida,
    pedidoId:null,
    despachoPedidoId:null,
    articuloPedidoId:null,
    numeroPedido:null,
    numeroDespachoPedido:null,
    responsableRecepcion:null,
    gastoId:null,
    loteId:null,
    produccionId:null,
    envioId:null,
    movimientoHuevosId:null,
    grupoGallinasId:null,
    conciliacionHuevosId:null,
    huevosUnidades:{$exists:false},
    cierre:{$ne:"S"}
  }).session(session);
  if(!entrada){
    throw fallo(409,"La entrada ya no es compatible o fue vinculada a otro despacho.");
  }
  const asociados=await DocumentoInventario.find({
    "detalles.entradaId":entrada._id
  }).select("_id").session(session).lean();
  const filas=documento.detalles.filter(d=>String(d.entradaId)===String(entrada._id));
  const fila=filas[0];
  if(asociados.length!==1||String(asociados[0]._id)!==String(documento._id)||
    filas.length!==1||!fila||fila.pedidoId||fila.despachoPedidoId||fila.articuloPedidoId||
    fila.numeroPedido!=null||fila.numeroDespachoPedido!=null||
    String(fila.productoId)!==String(producto._id)||fila.codigo!==entrada.codigo||
    fila.cantidad!==entrada.cantidad||fila.categoria!==(entrada.categoria||"")){
    throw fallo(409,"El detalle del documento no coincide con la entrada seleccionada.");
  }
  const antes=entrada.toObject();
  entrada.set({...vinculacion,responsableRecepcion:responsable});
  await entrada.save({session});
  fila.set(vinculacion);
  return {entradaId:entrada._id,antes,despues:entrada.toObject()};
}
// GENERAR ENTRADAS DE RECEPCIÓN DE PEDIDOS
async function generarEntradasRecepcionPedido(pedido,envio,articulosRecibidos,responsable,fechaRecepcion,session,opciones={}){
  if(pedido.sedeOrigen!==TIENDITA)return;
  const recibidos=articulosRecibidos.filter(a=>a.cantidadRecibida>0);
  if(!recibidos.length)return;
  const dia=diaRealPedido(fechaRecepcion);
  const fecha=new Date(`${dia}T00:00:00.000Z`);
  const motivo="PRODUCCIÓN DEL MONASTERIO";
  await tocarDias([{fecha:dia,sede:TIENDITA}],session);
  await comprobarPeriodoTrasladado(dia,TIENDITA,session);
  await comprobarAbierta(dia,TIENDITA,session);
  const configHuevos=await configuracionHuevos(session);
  const idsHuevos=configHuevos?[
    configHuevos.productoMonasterioId,
    configHuevos.productoTienditaId
  ].map(String):[];
  const movimientos=[];
  for(const recibido of recibidos){
    const articulo=buscarArticuloPedido(pedido,recibido.articuloPedidoId);
    const producto=await Producto.findOne({
      _id:articulo.productoId,
      ...filtroProductosPedido(TIENDITA)
    }).session(session).lean();
    if(!producto){
      throw fallo(409,`El producto ${articulo.codigo} - ${articulo.descripcion} ya no existe en el inventario de la Tiendita.`);
    }
    if(idsHuevos.includes(String(producto._id)))continue;
    const controlado=await Entrada.exists({
      productoId:producto._id,
      $or:[
        {loteId:{$ne:null}},
        {produccionId:{$ne:null}},
        {envioId:{$ne:null}}
      ]
    }).session(session);
    if(controlado)continue;
    const duplicado=await Entrada.exists({
      despachoPedidoId:envio._id,
      articuloPedidoId:articulo._id
    }).session(session);
    if(duplicado){
      throw fallo(409,`El producto ${producto.codigo} de este despacho ya tiene una entrada registrada.`);
    }
    movimientos.push({producto,articulo,recibido});
  }
  if(!movimientos.length)return;
  // COORDINAR OPERACIONES SOBRE LOS MISMOS PRODUCTOS
  const idsProductos=[...new Set(movimientos.map(m=>String(m.producto._id)))].sort();
  for(const productoId of idsProductos){
    const bloqueo=await Producto.updateOne(
      {_id:productoId,...filtroProductosPedido(TIENDITA)},
      {$inc:{__v:1}},
      {session}
    );
    if(bloqueo.matchedCount!==1){
      throw fallo(409,"Un producto ya no pertenece a la Tiendita.");
    }
  }
  const documentos=await DocumentoInventario.find({
    tipo:"ENTRADA",sede:TIENDITA,fecha,motivo
  }).session(session);
  if(documentos.length>1){
    throw fallo(409,"Existen varios documentos de producción para esta fecha. Revise el inventario.");
  }
  let documento=documentos[0]||null;
  if(documento){
    if(documento.cierre==="S"){
      throw fallo(423,"La entrada de producción del día pertenece a un período cerrado.");
    }
    if(documento.estado==="VERIFICADO"){
      throw fallo(409,"La entrada de producción del día está verificada. Solicite a la administradora que la reabra antes de recibir el pedido.");
    }
  }
  // VERIFICAR POSIBLES ENTRADAS DUPLICADAS
  const coincidencias=[];
  for(const {producto,articulo,recibido} of movimientos){
    const posibles=await buscarDuplicidadEntradaPedido({
      sede:TIENDITA,
      fecha,
      productoId:producto._id,
      cantidad:recibido.cantidadRecibida,
      motivo,
      origen:"PEDIDO",
      session
    });
    for(const posible of posibles){
      const filas=documento?.detalles.filter(d=>String(d.entradaId)===posible.entradaId)||[];
      const fila=filas[0];
      coincidencias.push({
        ...posible,
        articuloPedidoId:String(articulo._id),
        descripcion:producto.descripcion,
        numeroPedidoRecepcion:pedido.numero,
        numeroDespachoRecepcion:envio.numeroEnvio,
        candidataVinculacion:Boolean(
          posible.candidataVinculacion&&
          posible.documentoId===String(documento?._id)&&
          +new Date(posible.fecha)===+fecha&&
          posible.cantidadRegistrada===recibido.cantidadRecibida&&
          posible.codigo===producto.codigo&&
          filas.length===1&&fila&&!fila.pedidoId&&!fila.despachoPedidoId&&!fila.articuloPedidoId&&
          fila.numeroPedido==null&&fila.numeroDespachoPedido==null&&
          String(fila.productoId)===String(producto._id)&&
          fila.codigo===producto.codigo&&
          fila.cantidad===recibido.cantidadRecibida
        )
      });
    }
  }
  const {decisiones,autorizada}=resolverDuplicidadesRecepcion(
    pedido,envio,dia,coincidencias,opciones
  );
  const nuevas=movimientos.filter(m=>
    decisiones.get(String(m.articulo._id))?.accion!=="VINCULAR"
  ).length;
  if((documento?.detalles.length||0)+nuevas>200){
    throw fallo(409,"La entrada del día superaría el máximo de 200 artículos.");
  }
  const antes=documento?.toObject()||null;
  if(!documento){
    const referencia=await siguienteReferenciaDocumento("ENTRADA",session);
    documento=new DocumentoInventario({
      tipo:"ENTRADA",
      referencia,
      fecha,
      sede:TIENDITA,
      motivo,
      observaciones:"Entradas de producción del Monasterio.",
      registradoPor:responsable.usuarioId,
      estado:"PENDIENTE",
      detalles:[],
      claveOperacion:`PEDIDOS-${envio._id}`,
      firmaOperacion:`RECEPCION-PEDIDOS-${envio._id}`
    });
  }
  const cambios=[];
  for(const {producto,articulo,recibido} of movimientos){
    const vinculacion={
      pedidoId:pedido._id,
      despachoPedidoId:envio._id,
      articuloPedidoId:articulo._id,
      numeroPedido:pedido.numero,
      numeroDespachoPedido:envio.numeroEnvio
    };
    const decision=decisiones.get(String(articulo._id));
    // VINCULAR UNA ENTRADA EXISTENTE SIN AUMENTAR EL INVENTARIO
    if(decision?.accion==="VINCULAR"){
      const cambio=await vincularEntradaRecepcion(
        documento,decision.entradaId,producto,recibido,vinculacion,responsable,fecha,motivo,session
      );
      cambios.push({
        accion:"VINCULAR",
        ...vinculacion,
        cantidad:recibido.cantidadRecibida,
        ...cambio
      });
      continue;
    }
    // GENERAR UNA NUEVA ENTRADA
    const precioVenta=Number(producto.venta||0);
    const entrada=new Entrada({
      fecha,
      sede:TIENDITA,
      categoria:producto.categoria||"",
      productoId:producto._id,
      codigo:producto.codigo,
      cantidad:recibido.cantidadRecibida,
      observacion:motivo,
      precioCompra:0,
      precioVenta,
      ...vinculacion,
      responsableRecepcion:responsable
    });
    await entrada.save({session});
    documento.detalles.push({
      productoId:producto._id,
      codigo:producto.codigo,
      descripcion:producto.descripcion,
      categoria:producto.categoria||"",
      unidad:producto.medida||"",
      cantidad:recibido.cantidadRecibida,
      precioVenta,
      entradaId:entrada._id,
      ...vinculacion
    });
    cambios.push({
      accion:"GENERAR",
      ...vinculacion,
      entradaId:entrada._id,
      cantidad:entrada.cantidad
    });
  }
  await documento.save({session});
  // AUDITORÍA DE AUTORIZACIONES ADMINISTRATIVAS
  if(autorizada){
    await mongoose.connection.db.collection("auditoriaDocumentosInventario").insertOne({
      documentoId:documento._id,
      referencia:documento.referencia,
      accion:"AUTORIZACION_DUPLICIDAD_PEDIDO",
      usuarioId:autorizada.usuarioId,
      fecha:autorizada.fecha,
      motivo:autorizada.motivo,
      pedidoId:pedido._id,
      despachoPedidoId:envio._id,
      coincidencias,
      cambios,
      antes,
      despues:documento.toObject()
    },{session});
  }
}

// =============================================
// CONFIRMAR RECEPCIÓN EN LA TIENDITA
// =============================================

export async function recibirDespachoTiendita(
  req,
  res
) {

  let fotografias = [];

  let guardado = false;

  try {

    const responsable = responsablePedido(
      req,
      TIENDITA
    );

    const datos=req.body||{};
    const autorizacionDuplicidad=leerAutorizacionDuplicidad(datos.autorizacionDuplicidad);
      if(autorizacionDuplicidad&&req.usuarioCaja?.rol!=="ADMINISTRADOR"){
        throw fallo(403,"Solamente la administradora puede autorizar una posible duplicidad.");
      }

    const envioId = validarIdPedido(
      req.params.envioId
    );

    const observaciones = textoPedido(
      datos.observaciones,
      2000
    );

    // -----------------------------------------
    // VALIDAR VERSIÓN DEL ENVÍO
    // -----------------------------------------

    const versionTexto = String(
      datos.version ?? ""
    );

    if (!/^\d+$/.test(versionTexto)) {

      throw fallo(
        400,
        "Versión del envío inválida."
      );

    }

    const version = Number(versionTexto);

    let datosArticulos;

    try {

      datosArticulos =
        typeof datos.articulos === "string"

          ? JSON.parse(datos.articulos)

          : datos.articulos;

    } catch {

      throw fallo(
        400,
        "No se pudieron interpretar los artículos."
      );

    }

    // -----------------------------------------
    // COMPROBAR PEDIDO Y ENVÍO
    // -----------------------------------------

    const pedidoInicial =
      await obtenerPedidoInterno(
        req.params.id,req[ENVIO_UNIFICADO]?.session
      );

    const envioInicial =
      await EnvioPedido.findById(envioId).session(req[ENVIO_UNIFICADO]?.session||null);

    if (!envioInicial) {

      throw fallo(
        404,
        "No se encontró el envío solicitado."
      );

    }

    comprobarRecepcionTiendita(

      pedidoInicial,

      envioInicial,

      version

    );

    prepararArticulosRecepcion(
      envioInicial,
      datosArticulos
    );

    // -----------------------------------------
    // FOTOGRAFÍAS OPCIONALES DE RECEPCIÓN
    // -----------------------------------------

    const archivos = req.files || [];

    if (archivos.length) {

      fotografias =
        await guardarFotografiasPedido(

          archivos,

          "RECEPCION",

          responsable

        );

    }

    // -----------------------------------------
    // REGISTRAR RECEPCIÓN
    // -----------------------------------------

    const resultado = await transaccionPedido(

      async session => {

        const pedido =
          await obtenerPedidoInterno(
            req.params.id,
            session
          );

        const envio =
          await EnvioPedido.findById(envioId)
            .session(session);

        if (!envio) {

          throw fallo(
            404,
            "No se encontró el envío."
          );

        }

        if(envio.envioUnificadoId&&String(envio.envioUnificadoId)!==String(req[ENVIO_UNIFICADO]?.id||""))throw fallo(409,"Reciba este despacho desde Recepción de mercancía (envío unificado).");
        comprobarRecepcionTiendita(

          pedido,

          envio,

          version

        );

        const articulosRecibidos =
          prepararArticulosRecepcion(

            envio,

            datosArticulos

          );

        const novedades=[];
        const fechaRecepcion=fechaOperacionPedido(req,datos.fechaRecepcion,datos.horaRecepcion);
          if(fechaRecepcion<envio.fechaEnvio)throw fallo(400,"La recepción no puede ser anterior al despacho.");
          if(datos.fechaRecepcion!==undefined){
          await bloquearFechasPedido([{fecha:diaRealPedido(fechaRecepcion),sede:TIENDITA}],session);
        }
          await generarEntradasRecepcionPedido(
            pedido,envio,articulosRecibidos,responsable,fechaRecepcion,session,
            {req,autorizacion:autorizacionDuplicidad}
          );

        // -------------------------------------
        // ACTUALIZAR CANTIDADES RECIBIDAS
        // -------------------------------------

        for (
          const recibido of articulosRecibidos
        ) {

          const articuloEnvio =
            envio.articulos.find(

              a =>
                String(a.articuloPedidoId) ===
                String(recibido.articuloPedidoId)

            );

          const articuloPedido =
            buscarArticuloPedido(

              pedido,

              recibido.articuloPedidoId

            );

          articuloEnvio.cantidadRecibida =
            recibido.cantidadRecibida;

          articuloEnvio.observacionesRecepcion =
            recibido.observaciones;

          articuloPedido.cantidadRecibida =
            redondearCantidad(

              articuloPedido.cantidadRecibida +

              recibido.cantidadRecibida

            );

          validarCantidadesArticulo(
            articuloPedido
          );

          // -----------------------------------
          // REGISTRAR DIFERENCIAS
          // -----------------------------------
          if (recibido.diferencia > 0) {
            novedades.push(
              `${recibido.descripcion}: ` +
              `enviados ${recibido.cantidadEnviada}, ` +
              `recibidos ${recibido.cantidadRecibida}. ` +
              `Diferencia: ${recibido.diferencia}. ` +
              recibido.observaciones
            );        
          }
        }

        // -------------------------------------
        // ACTUALIZAR REGISTRO DEL ENVÍO
        // -------------------------------------
        envio.fechaRecepcion =
          fechaRecepcion;
        envio.responsableRecepcion =
          responsable;
        envio.fotografiasRecepcion =
          fotografias;
        envio.observacionesRecepcion =
          observaciones;
        envio.tieneNovedades =
          novedades.length > 0;
        envio.novedades =
          novedades.join("\n");
        envio.estado = envio.tieneNovedades
          ? "RECIBIDO_CON_NOVEDADES"
          : "RECIBIDO";
        await envio.save({
          session
        });

        // -------------------------------------
        // ACTUALIZAR PEDIDO PRINCIPAL
        // -------------------------------------

        await actualizarFechasDespachos(pedido,session);

        const estados =
          actualizarEstadoPedido(pedido);

        registrarHistorialPedido(

          pedido,

          {

            accion: envio.tieneNovedades

              ? "RECEPCION_CON_NOVEDADES"

              : "RECEPCION_TIENDITA",

            sede: TIENDITA,

            responsable,

            ...estados,

            observaciones:

              observaciones ||

              `Recepción del despacho N.º ` +
              `${envio.numeroEnvio}.`,

            cambios: {

              envioId: envio._id,

              numeroEnvio: envio.numeroEnvio,

              articulos: articulosRecibidos,

              tieneNovedades:
                envio.tieneNovedades,

              novedades: envio.novedades,

              cantidadFotografias:
                fotografias.length

            }

          }

        );

        await pedido.save({
          session
        });

        return {

          pedido: pedido.toObject(),

          envio: envio.toObject()

        };

      },req[ENVIO_UNIFICADO]?.session

    );

    guardado = true;

    return res.json({

      ok: true,

      mensaje: resultado.envio.tieneNovedades

        ? "Recepción registrada con novedades. " +
          "Las diferencias requieren revisión."

        : "Recepción confirmada correctamente.",

      pedido: pedidoParaConsulta(
        resultado.pedido,
        true
      ),

      envio: {

        ...resultado.envio,

        fechaEnvioTexto:
          mostrarFechaPedido(
            resultado.envio.fechaEnvio
          ),

        fechaRecepcionTexto:
          mostrarFechaPedido(
            resultado.envio.fechaRecepcion
          ),

        fotografiasEnvio:
          fotografiasParaConsulta(
            resultado.envio.fotografiasEnvio
          ),

        fotografiasRecepcion:
          fotografiasParaConsulta(
            resultado.envio.fotografiasRecepcion
          )

      }

    });

  } catch (error) {
    if(req[ENVIO_UNIFICADO])throw error;

    const guardadoIncierto =
      error.hasErrorLabel?.(
        "UnknownTransactionCommitResult"
      ) === true;

    if (
      !guardado &&
      !guardadoIncierto &&
      fotografias.length
    ) {

      await eliminarFotografiasPedido(
        fotografias
      );

    }

    if (guardadoIncierto) {

      console.error(

        "Confirmación incierta de recepción:",

        req.params.envioId

      );

    }

    return responderErrorPedido(
      res,
      error
    );

  }

}
// =============================================
// REGISTRAR ENTREGA AL CLIENTE
// =============================================

export async function entregarPedidoCliente(req, res) {
  try {
    const sede = sedeOperacionPedido(req);
    const responsable = responsablePedido(req, sede);
    const datos = req.body || {};
    const observaciones = textoPedido(datos.observaciones, 2000);
    const recibidoPor = textoPedido(datos.recibidoPor, 200, true);
    if (!Array.isArray(datos.articulos) || !datos.articulos.length || datos.articulos.length > 100) {
      throw fallo(400, "Debe seleccionar los artículos a entregar.");
    }
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarPedidoActivo(pedido);
      const directa = entregaDirectaRubio(pedido);
      const sedeEntrega = directa ? MONASTERIO : TIENDITA;
      if (sede !== sedeEntrega) {
        throw fallo(403, "El pedido debe entregarse en la sede correspondiente al lugar de entrega.");
      }
      // COMPROBAR CONDICIONES DE ENTREGA
      if (directa) {
        if (pedido.sedeOrigen !== MONASTERIO && !pedido.fechaRecepcionMonasterio) {
          throw fallo(409, "Debe confirmar la recepción del pedido en el Monasterio.");
        }
        if (pedido.modificacionPendiente || pedido.revisionConfirmadaMonasterio !== pedido.revision) {
          throw fallo(409, "Existen modificaciones pendientes de confirmar.");
        }
      } else if (!pedido.fechaUltimaRecepcionTiendita) {
        throw fallo(409, "Todavía no se han recibido productos de este pedido en la Tiendita.");
      }

      // COMPROBAR VERSIÓN
      if (!Number.isSafeInteger(datos.version) || datos.version !== pedido.__v) {
        throw fallo(409, "El pedido fue actualizado. Consulte nuevamente las cantidades.");
      }
      const identificadores = new Set();
      const cambios = [];
      const fechaEntregaReal=fechaOperacionPedido(req,datos.fechaEntregaReal,datos.horaEntregaReal);
        if(fechaEntregaReal<new Date(pedido.fechaPedido)){
          throw fallo(400,"La fecha real de entrega no puede ser anterior a la fecha del pedido.");
        }

      // VALIDAR FECHAS DE ENTREGAS ANTERIORES
      for(const h of pedido.historial||[]){
        if(!["ENTREGA_COMPLETA_CLIENTE","ENTREGA_PARCIAL_CLIENTE"].includes(h.accion))continue;
          const anterior=new Date(h.cambios?.fechaEntregaReal||h.fecha);
        if(fechaEntregaReal<anterior){
          throw fallo(409,"La fecha indicada no puede ser anterior a una entrega al cliente ya registrada.");
          }
        }
      
      // PROTEGER CIERRES EN ENTREGAS CON FECHA MANUAL
      if(datos.fechaEntregaReal!==undefined||datos.horaEntregaReal!==undefined){
        const fecha=new Date(`${diaRealPedido(fechaEntregaReal)}T00:00:00.000Z`);
          await bloquearFechasPedido([{fecha,sede}],session);
        }

      // CONSULTAR RECEPCIONES ANTERIORES A LA ENTREGA
const cantidadesRecibidas=new Map();
if(!directa){
  const envios=await EnvioPedido.find({
    pedidoId:pedido._id,
    sedeDestino:TIENDITA,
    estado:{$in:["RECIBIDO","RECIBIDO_CON_NOVEDADES"]},
    fechaRecepcion:{$ne:null,$lte:fechaEntregaReal}
  }).select("articulos.articuloPedidoId articulos.cantidadRecibida").session(session).lean();
  for(const envio of envios){
    for(const a of envio.articulos){
      const clave=String(a.articuloPedidoId);
      cantidadesRecibidas.set(clave,redondearCantidad(
        (cantidadesRecibidas.get(clave)||0)+a.cantidadRecibida
      ));
    }
  }
}
      
        // REGISTRAR ARTÍCULOS ENTREGADOS
      for (const dato of datos.articulos) {
        if (!dato || typeof dato !== "object" || Array.isArray(dato)) {
          throw fallo(400, "Artículo de entrega inválido.");
        }
        const articuloId = validarIdPedido(dato.articuloId);
        const clave = String(articuloId);
        if (identificadores.has(clave)) {
          throw fallo(400, "No puede repetir un artículo en la entrega.");
        }
        identificadores.add(clave);
        const articulo = buscarArticuloPedido(pedido, articuloId);
        const cantidad = cantidadPedido(dato.cantidad);
        const disponible = redondearCantidad(
          (directa ? articulo.cantidad : articulo.cantidadRecibida) -
          articulo.cantidadEntregada
        );
        if (cantidad > disponible) {
          throw fallo(409, `Solo puede entregar ${disponible} de ${articulo.descripcion}.`);
        }

        // COMPROBAR DISPONIBILIDAD EN LA FECHA REAL DE ENTREGA
        if(!directa){
          const recibido=cantidadesRecibidas.get(String(articulo._id))||0;
          const disponibleFecha=redondearCantidad(recibido-articulo.cantidadEntregada);
          if(cantidad>disponibleFecha){
            throw fallo(409,`No puede registrar la entrega de ${articulo.descripcion} en esa fecha y hora. Cantidad disponible según las recepciones: ${Math.max(0,disponibleFecha)}.`);
          }
        }

        const cantidadAnterior = articulo.cantidadEntregada;
        articulo.cantidadEntregada = redondearCantidad(cantidadAnterior + cantidad);
        if (directa) {
          articulo.cantidadPreparada = Math.max(
            articulo.cantidadPreparada,
            articulo.cantidadEntregada
          );
        }
        validarCantidadesArticulo(articulo, pedido.lugarEntrega);
        cambios.push({
          articuloId: articulo._id,
          productoId: articulo.productoId,
          codigo: articulo.codigo,
          descripcion: articulo.descripcion,
          cantidadAnterior,
          cantidadEntregada: cantidad,
          cantidadEntregadaAcumulada: articulo.cantidadEntregada,
          cantidadSolicitada: articulo.cantidad,
          pendienteCliente: redondearCantidad(articulo.cantidad - articulo.cantidadEntregada)
        });
      }
      // COMPROBAR ENTREGA COMPLETA
      const entregaCompleta = pedido.articulos.every(a => a.cantidadEntregada === a.cantidad);
      if (entregaCompleta) {
        pedido.fechaEntregaCompleta = fechaEntregaReal;
        if (directa && !pedido.fechaPreparacionCompleta) {
          pedido.fechaPreparacionCompleta = fechaEntregaReal;
        }
      }
      const estados = actualizarEstadoPedido(pedido);
      // REGISTRAR HISTORIAL
      registrarHistorialPedido(pedido, {
        accion: entregaCompleta ? "ENTREGA_COMPLETA_CLIENTE" : "ENTREGA_PARCIAL_CLIENTE",
        sede,
        responsable,
        ...estados,
        observaciones: observaciones || (
          entregaCompleta ? "Pedido entregado completamente." : "Entrega parcial al cliente."
        ),
        cambios: {
          recibidoPor,
          fechaEntregaReal,
          lugarEntrega: pedido.lugarEntrega || "SAN CRISTÓBAL",
          entregaCompleta,
          articulos: cambios
        }
      });
      await pedido.save({session});

// VINCULAR FACTURA O APLICAR ENTREGA A FACTURAS EXISTENTES
if(datos.factura){
  const venta=await buscarVentaCredito(
    Number(datos.factura),
    sede,
    session,
    {obligatoria:true}
  );
  await vincularVentaPedido({
    pedidoId:pedido._id,
    venta,
    req,
    session
  });
}else{
  await aplicarEntregasFacturadas(pedido,req,session);
}

const confirmado=datos.factura
  ?await obtenerPedidoInterno(req.params.id,session)
  :pedido;

return {
  ...confirmado.toObject(),
  facturacion:await facturacionPedido(confirmado,session)
};
    });
    const entregaCompleta = pedido.estado === "ENTREGADO";
    return res.json({
      ok: true,
      mensaje: entregaCompleta
        ? "Pedido entregado completamente. El pedido ha sido finalizado."
        : "Entrega parcial registrada correctamente.",
      entregaCompleta,
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =========================================================
// VINCULAR FACTURA EXISTENTE AL PEDIDO
// =========================================================
export async function vincularFacturaPedido(req,res){
  try{
    const sede=sedeOperacionPedido(req);
    const resultado=await transaccionPedido(async session=>{
      const venta=await buscarVentaCredito(
        Number(req.body?.factura),sede,session,{obligatoria:true}
      );
      return vincularVentaPedido({
        pedidoId:req.params.id,
        venta,req,session,
        vistaPrevia:req.body?.vistaPrevia===true,
        confirmacion:typeof req.body?.confirmacion==="string"
          ?req.body.confirmacion:null,
        permitirPagoTercero:true,
        motivoTercero:req.body?.motivoTercero
      });
    });
    return res.json(req.body?.vistaPrevia===true
      ?{ok:true,propuesta:resultado}
      :{ok:true,facturacion:resultado,mensaje:"Factura asociada correctamente."});
  }catch(error){
    return responderErrorPedido(res,error);
  }
}

// =============================================
// ALERTAS Y CONTADORES DE PEDIDOS
// =============================================
export async function alertasPedidos(req, res) {
  try {
    const sede = req.query.sede;
    comprobarAcceso(req, sede);
    const ahora = new Date();
    const filtro = {
      estado: { $nin: ESTADOS_FINALIZADOS }
    };
    if (sede === MONASTERIO) {
      filtro.$or = [
        { sedeOrigen: MONASTERIO },
        { fechaEnvioMonasterio: { $ne: null } }
      ];
    }
    const pedidos = await Pedido.find(filtro)
      .select("-historial -fotografias -articulos.fotografias")
      .sort({ fechaEntrega: 1, numero: 1 })
      .lean();
    // Fecha comercial de Venezuela.
    const formatoDia = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Caracas",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const hoy = formatoDia.format(ahora);
    const manana = formatoDia.format(
      new Date(ahora.getTime() + 86400000)
    );
    const contadores = {
      activos: 0,
      sinEnviar: 0,
      pendientesRecepcionMonasterio: 0,
      pendientesElaboracion: 0,
      enElaboracion: 0,
      pendientesDespacho: 0,
      pendientesRecepcionTiendita: 0,
      pendientesEntrega: 0,
      modificacionesPendientes: 0,
      vencidos: 0,
      entregaHoy: 0,
      entregaManana: 0,
      urgentes: 0,
      proximos24Horas: 0,
      enviosPendientes: 0,
      enviosConNovedades: 0
    };
    const alertas = [];
    for (const pedido of pedidos) {
      const articulos = pedido.articulos;
      const origenMonasterio = pedido.sedeOrigen === MONASTERIO;
      const directa = entregaDirectaRubio(pedido);
      const sinEnviar = !origenMonasterio && !pedido.fechaEnvioMonasterio;
      const recibidoMonasterio = origenMonasterio || !!pedido.fechaRecepcionMonasterio;
      const elaboracionIniciada = !!pedido.fechaInicioElaboracion;
      const porPreparar = articulos.some(a => a.cantidadPreparada < a.cantidad);
      const porDespachar = !directa && recibidoMonasterio &&
        articulos.some(a => a.cantidadEnviada < a.cantidad);
      const porRecibir = !directa &&
        articulos.some(a => a.cantidadEnviada > a.cantidadRecibida);
      const porEntregar = directa
        ? recibidoMonasterio && articulos.some(a => a.cantidadEntregada < a.cantidad)
        : articulos.some(a => a.cantidadRecibida > a.cantidadEntregada);
      const despachoIncompleto = !directa &&
        articulos.some(a => a.cantidadEnviada < a.cantidad);
      
      contadores.activos++;

      if (sinEnviar) contadores.sinEnviar++;

      if (!sinEnviar && !recibidoMonasterio) {
        contadores.pendientesRecepcionMonasterio++;
      }

      if (recibidoMonasterio && !elaboracionIniciada) {
        contadores.pendientesElaboracion++;
      }

      if (elaboracionIniciada && porPreparar) {
        contadores.enElaboracion++;
      }

      if (porDespachar) contadores.pendientesDespacho++;
      if (porRecibir) contadores.pendientesRecepcionTiendita++;
      if (porEntregar) contadores.pendientesEntrega++;

      if (pedido.modificacionPendiente) {
        contadores.modificacionesPendientes++;
      }

      // Alertas según las responsabilidades de cada sede.
      const relevante = sede === TIENDITA
        ? (!directa || pedido.sedeOrigen === TIENDITA)
        : (directa || despachoIncompleto || pedido.modificacionPendiente);

      if (!relevante) continue;

      const fechaEntrega = new Date(pedido.fechaEntrega);
      const diaEntrega = formatoDia.format(fechaEntrega);
      const minutos = (fechaEntrega.getTime() - ahora.getTime()) / 60000;

      const vencido = minutos <= 0;
      const urgente = minutos > 0 && minutos < 180;
      const proximo = minutos >= 180 && minutos <= 1440;
      const entregaHoy = diaEntrega === hoy;
      const entregaManana = diaEntrega === manana;

      if (vencido) contadores.vencidos++;
      if (urgente) contadores.urgentes++;
      if (proximo) contadores.proximos24Horas++;
      if (entregaHoy) contadores.entregaHoy++;
      if (entregaManana) contadores.entregaManana++;

      if (
        vencido ||
        urgente ||
        proximo ||
        entregaHoy ||
        entregaManana ||
        pedido.modificacionPendiente
      ) {
        alertas.push({
          _id: pedido._id,
          numero: pedido.numero,
          numeroFormateado: formatoNumeroPedido(pedido.numero),
          cliente: pedido.cliente,
          telefono: pedido.telefono,
          estado: pedido.estado,
          fechaEntrega: pedido.fechaEntrega,
          fechaEntregaTexto: mostrarFechaPedido(pedido.fechaEntrega),
          fechaEntregaSolo: mostrarSoloFechaPedido(pedido.fechaEntrega),
          horaEntregaTexto: mostrarSoloHoraPedido(pedido.fechaEntrega),
          sedeOrigen: pedido.sedeOrigen || TIENDITA,
          lugarEntrega: pedido.lugarEntrega || "SAN CRISTÓBAL",
          categorias: [...new Set(articulos.map(a => a.categoria))],
          semaforo: semaforoPedido(pedido, ahora),
          minutosRestantes: Math.floor(minutos),
          vencido,
          urgente,
          entregaHoy,
          entregaManana,
          modificacionPendiente: pedido.modificacionPendiente,
          porPreparar,
          porDespachar,
          porRecibir,
          porEntregar
        });
      }
    }

    // Contar despachos pendientes y con novedades.
    const pedidosIds = pedidos.map(p => p._id);

    contadores.enviosPendientes = await EnvioPedido.countDocuments({
      pedidoId: { $in: pedidosIds },
      estado: "ENVIADO"
    });

    contadores.enviosConNovedades = await EnvioPedido.countDocuments({
      pedidoId: { $in: pedidosIds },
      estado: "RECIBIDO_CON_NOVEDADES"
    });

    alertas.sort((a, b) =>
      a.minutosRestantes - b.minutosRestantes ||
      a.numero - b.numero
    );

    // PEDIDOS ENTREGADOS PENDIENTES DE FACTURACIÓN
const pedidosEntregados=(await Pedido.find({
  estado:{$ne:"CANCELADO"},
  "articulos.cantidadEntregada":{$gt:0}
}).select("numero cliente lugarEntrega sedeOrigen estado articulos.productoId articulos.cantidad articulos.cantidadEntregada articulos.codigo articulos.descripcion fechaEntregaCompleta").lean())
  .filter(p=>(entregaDirectaRubio(p)?MONASTERIO:TIENDITA)===sede);

const facturaciones=await facturacionPedidos(pedidosEntregados);

const pendientesFacturacion=pedidosEntregados
  .filter(p=>facturaciones.get(String(p._id))?.pendientes.length)
  .map(p=>({
    _id:p._id,
    numero:p.numero,
    numeroFormateado:formatoNumeroPedido(p.numero),
    cliente:p.cliente,
    fechaEntregaCompleta:p.fechaEntregaCompleta,
    facturacion:facturaciones.get(String(p._id))
  }));

contadores.pendientesFacturacion=pendientesFacturacion.length;

    return res.json({
      ok: true,
      sede,
      pendientesFacturacion,
      fechaConsulta:ahora,
      fechaConsulta: ahora,
      fechaConsultaTexto: mostrarFechaPedido(ahora),
      contadores,
      alertas
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}
// =============================================
// CANCELAR PEDIDO
// =============================================

export async function cancelarPedido(req,res){
  try{
    const sede=sedeOperacionPedido(req);
    const responsable=responsablePedido(req,sede);
    const datos=req.body||{};
    const motivo=textoPedido(datos.motivo,2000,true);
    const pedido=await transaccionPedido(async session=>{
      const pedido=await obtenerPedidoInterno(req.params.id,session);
      comprobarOrigenPedido(pedido,sede);
      comprobarPedidoActivo(pedido);
      if(!Number.isSafeInteger(datos.version)||datos.version!==pedido.__v){
        throw fallo(409,"El pedido fue actualizado. Consulte nuevamente.");
      }
      // VERIFICAR FACTURACIÓN
      if((await facturacionPedido(pedido,session)).facturas.length){
        throw fallo(409,"El pedido tiene una factura vinculada. Requiere una cancelación administrativa de la venta.");
      }
      // IMPEDIR CANCELACIÓN DE PEDIDOS ENTREGADOS
      if(pedido.articulos.some(a=>a.cantidadEntregada>0)){
        throw fallo(409,"El pedido tiene artículos entregados al cliente. No se puede cancelar.");
      }
      // CANCELACIÓN ESPECIAL DE PEDIDOS RECIBIDOS
      const recibidoCompleto=
        sede==="TIENDITA"&&
        pedido.estado==="RECIBIDO_COMPLETAMENTE"&&
        pedido.articulos.length>0&&
        pedido.articulos.every(a=>
          a.cantidad>0&&
          a.cantidadRecibida>=a.cantidad&&
          a.cantidadEnviada===a.cantidadRecibida
        );
      if(recibidoCompleto){
        if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
          throw fallo(403,"Solo el administrador puede cancelar un pedido recibido completamente.");
        }
      }else{
        // CONSERVAR RESTRICCIONES DE CANCELACIÓN NORMAL
        const tieneMovimientos=pedido.articulos.some(a=>
          a.cantidadPreparada>0||
          a.cantidadEnviada>0||
          a.cantidadRecibida>0||
          a.cantidadEntregada>0
        );
        if(tieneMovimientos||pedido.fechaInicioElaboracion){
          throw fallo(409,"El pedido ya inició su elaboración o tiene movimientos. Requiere una cancelación especial.");
        }
        const tieneEnvios=await EnvioPedido.exists({
          pedidoId:pedido._id,
          estado:{$ne:"CANCELADO"}
        }).session(session);
        if(tieneEnvios){
          throw fallo(409,"El pedido tiene despachos registrados.");
        }
      }
      // REGISTRAR CANCELACIÓN SIN ALTERAR INVENTARIO
      const estadoAnterior=pedido.estado;
      pedido.estado="CANCELADO";
      pedido.fechaCancelacion=new Date();
      pedido.motivoCancelacion=motivo;
      pedido.modificacionPendiente=false;
      registrarHistorialPedido(pedido,{
        accion:recibidoCompleto?"CANCELACION_ADMINISTRATIVA_PEDIDO":"CANCELACION_PEDIDO",
        sede,
        responsable,
        estadoAnterior,
        estadoNuevo:"CANCELADO",
        observaciones:recibidoCompleto
          ?`${motivo}. Mercancía recibida conservada en el inventario de Tiendita.`
          :motivo
      });
      await pedido.save({session});
      return pedido.toObject();
    });
    return res.json({
      ok:true,
      mensaje:"Pedido cancelado correctamente.",
      pedido:pedidoParaConsulta(pedido,true)
    });
  }catch(error){
    return responderErrorPedido(res,error);
  }
}

// =============================================
// CORREGIR CANTIDADES PREPARADAS
// =============================================
export async function corregirPreparacionPedido(req, res) {
  try {
    const responsable = responsablePedido(req, MONASTERIO);
    const datos = req.body || {};
    const motivo = textoPedido(datos.motivo, 2000, true);
    if (!Array.isArray(datos.articulos) || !datos.articulos.length || datos.articulos.length > 100) {
      throw fallo(400, "Seleccione los artículos que desea corregir.");
    }
    const pedido = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarDespachoPedido(pedido, datos.version);
      const directa = entregaDirectaRubio(pedido);
      const identificadores = new Set();
      const cambios = [];
      for (const dato of datos.articulos) {
        if (!dato || typeof dato !== "object" || Array.isArray(dato)) {
          throw fallo(400, "Artículo inválido.");
        }
        validarIdPedido(dato.articuloId);
        const clave = String(dato.articuloId);
        if (identificadores.has(clave)) {
          throw fallo(400, "No puede repetir artículos.");
        }
        identificadores.add(clave);
        const articulo = buscarArticuloPedido(pedido, dato.articuloId);
        const cantidad = cantidadPedido(dato.cantidadPreparada, true);
        const anterior = articulo.cantidadPreparada;
        if (cantidad > articulo.cantidad) {
          throw fallo(400, `La cantidad preparada de ${articulo.descripcion} no puede superar la solicitada.`);
        }
        const cantidadMinima = directa
          ? articulo.cantidadEntregada
          : articulo.cantidadEnviada;
        if (cantidad < cantidadMinima) {
          throw fallo(409, `No puede reducir la preparación de ${articulo.descripcion} por debajo de la cantidad ya ${directa ? "entregada" : "despachada"}.`);
        }
        if (cantidad === anterior) continue;
        articulo.cantidadPreparada = cantidad;
        validarCantidadesArticulo(articulo, pedido.lugarEntrega);
        cambios.push({
          articuloId: articulo._id,
          descripcion: articulo.descripcion,
          cantidadAnterior: anterior,
          cantidadCorregida: cantidad,
          diferencia: redondearCantidad(cantidad - anterior)
        });
      }
      if (!cambios.length) {
        throw fallo(400, "No se encontraron cantidades para corregir.");
      }
      const completo = pedido.articulos.every(a => a.cantidadPreparada === a.cantidad);
      pedido.fechaPreparacionCompleta = completo
        ? pedido.fechaPreparacionCompleta || new Date()
        : null;
      const estados = actualizarEstadoPedido(pedido);
      registrarHistorialPedido(pedido, {
        accion: "CORRECCION_PREPARACION",
        sede: MONASTERIO,
        responsable,
        ...estados,
        observaciones: motivo,
        cambios
      });
      await pedido.save({ session });
      return pedido.toObject();
    });
    return res.json({
      ok: true,
      mensaje: "Cantidades preparadas corregidas correctamente.",
      pedido: pedidoParaConsulta(pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// =============================================
// CONCILIAR FALTANTES Y AUTORIZAR REPOSICIÓN
// =============================================
export async function conciliarDespachoPedido(req, res) {
  try {
    const responsable = responsablePedido(req, MONASTERIO);
    const datos = req.body || {};
    const motivo = textoPedido(datos.motivo, 2000, true);

    validarIdPedido(req.params.envioId);

    const resultado = await transaccionPedido(async session => {
      const pedido = await obtenerPedidoInterno(req.params.id, session);
      comprobarPedidoActivo(pedido);

      const envio = await EnvioPedido.findById(
        req.params.envioId
      ).session(session);

      if (!envio || String(envio.pedidoId) !== String(pedido._id)) {
        throw fallo(404, "No se encontró el despacho.");
      }

      if (envio.estado !== "RECIBIDO_CON_NOVEDADES") {
        throw fallo(409, "El despacho no tiene novedades para conciliar.");
      }

      if (
        !Number.isSafeInteger(datos.version) ||
        datos.version !== pedido.__v
      ) {
        throw fallo(409, "El pedido fue actualizado. Consulte nuevamente.");
      }

      // Evitar conciliar dos veces el mismo despacho.
      const conciliado = pedido.historial.some(h =>
        h.accion === "CONCILIACION_DESPACHO" &&
        String(h.cambios?.envioId) === String(envio._id)
      );

      if (conciliado) {
        throw fallo(409, "Este despacho ya fue conciliado.");
      }

      const cambios = [];

      for (const articuloEnvio of envio.articulos) {
        const faltante = redondearCantidad(
          articuloEnvio.cantidadEnviada -
          articuloEnvio.cantidadRecibida
        );

        if (faltante <= 0) continue;

        const articulo = buscarArticuloPedido(
          pedido,
          articuloEnvio.articuloPedidoId
        );

        const enviadoAnterior = articulo.cantidadEnviada;
        const preparadoAnterior = articulo.cantidadPreparada;

        const nuevoEnviado = redondearCantidad(
          enviadoAnterior - faltante
        );

        const nuevoPreparado = redondearCantidad(
          preparadoAnterior - faltante
        );

        if (
          nuevoEnviado < articulo.cantidadRecibida ||
          nuevoPreparado < nuevoEnviado
        ) {
          throw fallo(
            409,
            `No se puede conciliar ${articulo.descripcion}. ` +
            "Revise las cantidades registradas."
          );
        }

        articulo.cantidadEnviada = nuevoEnviado;
        articulo.cantidadPreparada = nuevoPreparado;

        validarCantidadesArticulo(articulo);

        cambios.push({
          articuloId: articulo._id,
          descripcion: articulo.descripcion,
          cantidadOriginalDespacho: articuloEnvio.cantidadEnviada,
          cantidadRecibidaDespacho: articuloEnvio.cantidadRecibida,
          cantidadFaltante: faltante,
          enviadoAnterior,
          enviadoActual: nuevoEnviado,
          preparadoAnterior,
          preparadoActual: nuevoPreparado,
          cantidadPorReponer: faltante
        });
      }

      if (cambios.length) {
        pedido.fechaPreparacionCompleta = null;
      }

      const estados = actualizarEstadoPedido(pedido);

      registrarHistorialPedido(pedido, {
        accion: "CONCILIACION_DESPACHO",
        sede: MONASTERIO,
        responsable,
        ...estados,
        observaciones: motivo,
        cambios: {
          envioId: envio._id,
          numeroEnvio: envio.numeroEnvio,
          articulos: cambios
        }
      });

      await pedido.save({ session });

      return {
        pedido: pedido.toObject(),
        cambios
      };
    });

    return res.json({
      ok: true,
      mensaje: resultado.cambios.length
        ? "Despacho conciliado. Los faltantes quedan pendientes de reposición."
        : "Novedades del despacho revisadas correctamente.",
      reposiciones: resultado.cambios,
      pedido: pedidoParaConsulta(resultado.pedido, true)
    });
  } catch (error) {
    return responderErrorPedido(res, error);
  }
}

// CORREGIR FECHAS DE DESPACHO Y RECEPCIÓN
export async function corregirFechasDespacho(req,res){
  try{
    if(req.usuarioCaja?.rol!=="ADMINISTRADOR")throw fallo(403,"Esta acción corresponde a la administradora.");
    const responsable=responsablePedido(req,TIENDITA);
    const datos=req.body||{};
    const motivo=textoPedido(datos.motivo,500,true);
    const envioId=validarIdPedido(req.params.envioId);
    const resultado=await transaccionPedido(async session=>{
      const pedido=await obtenerPedidoInterno(req.params.id,session);
      const envio=await EnvioPedido.findById(envioId).session(session);
      if(!envio||String(envio.pedidoId)!==String(pedido._id))throw fallo(404,"Despacho no encontrado.");
      if(envio.envioUnificadoId&&!envio.fechaRecepcion)throw fallo(409,"Este despacho está en tránsito dentro de una salida unificada; recíbalo antes de corregir su fecha.");
      if(pedido.estado==="CANCELADO"||envio.estado==="CANCELADO")throw fallo(409,"No puede corregir un despacho cancelado.");
      if(!Number.isSafeInteger(datos.version)||datos.version!==envio.__v)throw fallo(409,"El despacho cambió. Actualice la consulta.");
      const anteriorEnvio=envio.fechaEnvio;
      const anteriorRecepcion=envio.fechaRecepcion;
      const nuevaEnvio=datos.fechaEnvio===undefined&&datos.horaEnvio===undefined?anteriorEnvio:fechaOperacionPedido(req,datos.fechaEnvio,datos.horaEnvio);
      if(!anteriorRecepcion&&(datos.fechaRecepcion!==undefined||datos.horaRecepcion!==undefined))throw fallo(409,"El despacho todavía no ha sido recibido.");
      const nuevaRecepcion=datos.fechaRecepcion===undefined&&datos.horaRecepcion===undefined?anteriorRecepcion:fechaOperacionPedido(req,datos.fechaRecepcion,datos.horaRecepcion);
      if(nuevaEnvio<pedido.fechaPedido||(nuevaRecepcion&&nuevaRecepcion<nuevaEnvio))throw fallo(400,"Revise la secuencia de fechas del pedido, despacho y recepción.");
      if(nuevaRecepcion&&anteriorRecepcion&&nuevaRecepcion>anteriorRecepcion&&pedido.articulos.some(a=>a.cantidadEntregada>0))throw fallo(409,"No puede retrasar la recepción de un pedido con entregas al cliente.");
      if(+nuevaEnvio===+anteriorEnvio&&+nuevaRecepcion===+anteriorRecepcion)throw fallo(400,"No hay cambios de fecha.");
      const alcances=[
        {fecha:diaRealPedido(anteriorEnvio),sede:MONASTERIO},
        {fecha:diaRealPedido(nuevaEnvio),sede:MONASTERIO}
      ];
      if(anteriorRecepcion){
        alcances.push(
          {fecha:diaRealPedido(anteriorRecepcion),sede:TIENDITA},
          {fecha:diaRealPedido(nuevaRecepcion),sede:TIENDITA}
        );
      }
      await bloquearFechasPedido(alcances,session);
      let traslado=null;
      if(anteriorRecepcion&&diaRealPedido(anteriorRecepcion)!==diaRealPedido(nuevaRecepcion)){
        traslado=await trasladarEntradasPedido(req,pedido,envio,anteriorRecepcion,nuevaRecepcion,motivo,session);
      }
      envio.fechaEnvio=nuevaEnvio;
      envio.fechaRecepcion=nuevaRecepcion;
      await envio.save({session});
      await actualizarFechasDespachos(pedido,session);
      registrarHistorialPedido(pedido,{
        accion:"CORRECCION_FECHA_RECEPCION",
        sede:TIENDITA,
        responsable,
        estadoAnterior:pedido.estado,
        estadoNuevo:pedido.estado,
        observaciones:motivo,
        cambios:{
          envioId:envio._id,
          numeroEnvio:envio.numeroEnvio,
          fechaEnvioAnterior:anteriorEnvio,
          fechaEnvioNueva:nuevaEnvio,
          fechaRecepcionAnterior:anteriorRecepcion,
          fechaRecepcionNueva:nuevaRecepcion,
          traslado
        }
      });
      await pedido.save({session});
      return {pedidoId:pedido._id,envioId:envio._id,traslado};
    });
    return res.json({
      ok:true,
      mensaje:"Fechas corregidas correctamente.",
      ...resultado
    });
  }catch(error){
    return responderErrorPedido(res,error);
  }
}
// TRASLADAR ENTRADAS AUTOMÁTICAS A LA FECHA CORRECTA
async function trasladarEntradasPedido(req,pedido,envio,anterior,nueva,motivo,session){
  const fechaAnterior=new Date(`${diaRealPedido(anterior)}T00:00:00.000Z`);
  const fechaNueva=new Date(`${diaRealPedido(nueva)}T00:00:00.000Z`);
  const entradas=await Entrada.find({despachoPedidoId:envio._id}).session(session);
  if(!entradas.length){
    if(pedido.sedeOrigen===TIENDITA&&envio.articulos.some(a=>a.cantidadRecibida>0)){
      throw fallo(409,"No se encontraron entradas automáticas. Revise el inventario antes de corregir.");
    }
    return null;
  }
  const ids=entradas.map(e=>e._id);
  const claves=new Set(ids.map(String));
  const documentos=await DocumentoInventario.find({"detalles.entradaId":{$in:ids}}).session(session);
  if(documentos.length!==1)throw fallo(409,"Las entradas no pertenecen a un único documento de inventario.");
  const origen=documentos[0];
  const base={
    tipo:"ENTRADA",
    sede:TIENDITA,
    motivo:"PRODUCCIÓN DEL MONASTERIO"
  };
  if(origen.tipo!==base.tipo||origen.sede!==base.sede||origen.motivo!==base.motivo||+origen.fecha!==+fechaAnterior){
    throw fallo(409,"El documento de origen no coincide con la recepción.");
  }
  const destinos=await DocumentoInventario.find({...base,fecha:fechaNueva}).session(session);
  if(destinos.length>1)throw fallo(409,"Hay varios documentos para la fecha de destino.");
  let destino=destinos[0];
  for(const doc of [origen,destino].filter(Boolean)){
    if(doc.cierre==="S")throw fallo(423,"El documento pertenece a un período cerrado.");
    if(doc.estado!=="PENDIENTE")throw fallo(409,`Reabra el documento ${doc.referencia} antes de corregir las fechas.`);
  }
  const filas=origen.detalles.filter(d=>claves.has(String(d.entradaId)));
  if(filas.length!==entradas.length||new Set(filas.map(d=>String(d.entradaId))).size!==entradas.length){
    throw fallo(409,"El detalle de inventario no coincide con las entradas.");
  }
  if((destino?.detalles.length||0)+filas.length>200)throw fallo(409,"El documento de destino superaría 200 artículos.");
  const antesOrigen=origen.toObject();
  const antesDestino=destino?.toObject()||null;
  if(!destino){
    const referencia=await siguienteReferenciaDocumento("ENTRADA",session);
    const clave=`CORRECCION-${new mongoose.Types.ObjectId()}`;
    destino=new DocumentoInventario({
      ...base,
      fecha:fechaNueva,
      referencia,
      registradoPor:req.usuarioCaja._id,
      estado:"PENDIENTE",
      detalles:[],
      observaciones:"Entradas de producción del Monasterio.",
      claveOperacion:clave,
      firmaOperacion:clave
    });
  }
  for(const entrada of entradas){
    const fila=filas.find(d=>String(d.entradaId)===String(entrada._id));
    const articulo=envio.articulos.find(a=>String(a.articuloPedidoId)===String(entrada.articuloPedidoId));
    if(
      !articulo||
      String(entrada.pedidoId)!==String(pedido._id)||
      String(fila.pedidoId)!==String(pedido._id)||
      String(fila.despachoPedidoId)!==String(envio._id)||
      String(fila.articuloPedidoId)!==String(entrada.articuloPedidoId)||
      String(entrada.productoId)!==String(articulo.productoId)||
      String(fila.productoId)!==String(entrada.productoId)||
      fila.cantidad!==entrada.cantidad||
      entrada.cantidad!==articulo.cantidadRecibida||
      entrada.sede!==TIENDITA||
      entrada.observacion!==base.motivo||
      +entrada.fecha!==+fechaAnterior||
      entrada.cierre==="S"
    ){
      throw fallo(409,"Una entrada no coincide con el despacho o está cerrada.");
    }
    const producto=await Producto.updateOne(
      {_id:entrada.productoId,...filtroProductosPedido(TIENDITA)},
      {$inc:{__v:1}},
      {session}
    );
    if(producto.matchedCount!==1)throw fallo(409,"Un producto ya no pertenece a la Tiendita.");
    entrada.fecha=fechaNueva;
    await entrada.save({session});
    destino.detalles.push(fila.toObject());
  }
  origen.detalles=origen.detalles.filter(d=>!claves.has(String(d.entradaId)));
  await destino.save({session});
  if(origen.detalles.length){
    await origen.save({session});
  }else{
    const borrado=await DocumentoInventario.deleteOne({
      _id:origen._id,
      __v:origen.__v,
      estado:"PENDIENTE",
      cierre:{$ne:"S"}
    },{session});
    if(borrado.deletedCount!==1)throw fallo(409,"El documento de origen cambió.");
  }
  const auditoria=mongoose.connection.db.collection("auditoriaDocumentosInventario");
  for(const [doc,antes,despues] of [
    [origen,antesOrigen,origen.detalles.length?origen.toObject():null],
    [destino,antesDestino,destino.toObject()]
  ]){
    await auditoria.insertOne({
      documentoId:doc._id,
      referencia:doc.referencia,
      accion:"CORRECCION_FECHA_RECEPCION",
      usuarioId:req.usuarioCaja._id,
      fecha:new Date(),
      motivo,
      pedidoId:pedido._id,
      despachoPedidoId:envio._id,
      antes,
      despues
    },{session});
  }
  return {
    origen:origen.referencia,
    destino:destino.referencia,
    entradas:ids.length
  };
}

// REGULARIZACIÓN DE ENTRADAS DE PEDIDOS
function comprobarAdministradoraPedidos(req){
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
    throw fallo(403,"Esta operación corresponde exclusivamente a la administradora.");
  }
  return responsablePedido(req,TIENDITA);
}
export async function listarRegularizacionPedidos(req,res){
  try{
    comprobarAdministradoraPedidos(req);
    const filtro={
      sedeOrigen:TIENDITA,
      estado:{$ne:"CANCELADO"}
    };
    const buscar=textoPedido(req.query.buscar,200);
    if(buscar){
      const seguro=buscar.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      filtro.$or=[{cliente:{$regex:seguro,$options:"i"}}];
      const numero=buscar.replace(/^PED-/i,"").trim();
      if(/^\d+$/.test(numero)){
        filtro.$or.push({numero:Number(numero)});
      }
    }
    const pedidos=await Pedido.find(filtro)
      .select("numero cliente estado sedeOrigen")
      .lean();
    const mapaPedidos=new Map(pedidos.map(p=>[String(p._id),p]));
    const filtroEnvios={
      pedidoId:{$in:pedidos.map(p=>p._id)},
      sedeDestino:TIENDITA,
      estado:{$in:["RECIBIDO","RECIBIDO_CON_NOVEDADES"]},
      fechaRecepcion:{$ne:null}
    };
    if(req.query.desde||req.query.hasta){
      filtroEnvios.fechaRecepcion={$ne:null};
      if(req.query.desde){
        filtroEnvios.fechaRecepcion.$gte=fechaHoraVenezuela(req.query.desde,"00:00");
      }
      if(req.query.hasta){
        filtroEnvios.fechaRecepcion.$lt=new Date(
          +fechaHoraVenezuela(req.query.hasta,"00:00")+86400000
        );
      }
    }
    const envios=await EnvioPedido.find(filtroEnvios)
      .select("-fotografiasEnvio -fotografiasRecepcion")
      .sort({fechaRecepcion:-1})
      .lean();
    const entradas=await Entrada.find({
      despachoPedidoId:{$in:envios.map(e=>e._id)}
    }).lean();
    const mapaEntradas=new Map(entradas.map(e=>[
      `${e.despachoPedidoId}:${e.articuloPedidoId}`,e
    ]));
    const config=await configuracionHuevos();
    const idsHuevos=config?[
      config.productoMonasterioId,
      config.productoTienditaId
    ].map(String):[];
    const idsProductos=[...new Set(envios.flatMap(e=>
      e.articulos.map(a=>String(a.productoId))
    ))];
    const especiales=await Entrada.distinct("productoId",{
      productoId:{$in:idsProductos},
      $or:[
        {loteId:{$ne:null}},
        {produccionId:{$ne:null}},
        {envioId:{$ne:null}}
      ]
    });
    const controlados=new Set([...idsHuevos,...especiales.map(String)]);
    const resultados=[];
    for(const envio of envios){
      const pedido=mapaPedidos.get(String(envio.pedidoId));
      if(!pedido)continue;
      const articulos=envio.articulos
        .filter(a=>a.cantidadRecibida>0)
        .map(a=>{
          const entrada=mapaEntradas.get(
            `${envio._id}:${a.articuloPedidoId}`
          );
          let estado="PENDIENTE_REVISION";
          if(entrada){
            estado=entrada.cantidad===a.cantidadRecibida&&
              String(entrada.productoId)===String(a.productoId)&&
              String(entrada.pedidoId)===String(pedido._id)&&
              entrada.sede===TIENDITA&&
              entrada.fecha?.toISOString().slice(0,10)===diaRealPedido(envio.fechaRecepcion)
              ?"REGULARIZADO":"INCONSISTENCIA";
          }else if(controlados.has(String(a.productoId))){
            estado="CONTROL_ESPECIAL";
          }
          return {
            articuloPedidoId:a.articuloPedidoId,
            productoId:a.productoId,
            codigo:a.codigo,
            descripcion:a.descripcion,
            cantidad:a.cantidadRecibida,
            estado,
            entradaId:entrada?._id||null
          };
        });
      if(!articulos.length)continue;
      resultados.push({
        pedidoId:pedido._id,
        numeroPedido:pedido.numero,
        numeroFormateado:formatoNumeroPedido(pedido.numero),
        cliente:pedido.cliente,
        estadoPedido:pedido.estado,
        envioId:envio._id,
        numeroEnvio:envio.numeroEnvio,
        version:envio.__v,
        fechaRecepcion:diaRealPedido(envio.fechaRecepcion),
        fechaRecepcionTexto:mostrarFechaPedido(envio.fechaRecepcion),
        articulos
      });
    }
    return res.json({ok:true,resultados});
  }catch(error){
    return responderErrorPedido(res,error);
  }
}

// BUSCAR ENTRADAS MANUALES PARA VINCULAR
export async function buscarEntradasRegularizacion(req,res){
  try{
    comprobarAdministradoraPedidos(req);
    const envioId=validarIdPedido(req.params.envioId);
    const articuloId=validarIdPedido(req.params.articuloId);
    const pedido=await obtenerPedidoInterno(req.params.id);
    comprobarOrigenPedido(pedido,TIENDITA);
    const envio=await EnvioPedido.findOne({
      _id:envioId,
      pedidoId:pedido._id,
      sedeDestino:TIENDITA,
      estado:{$in:["RECIBIDO","RECIBIDO_CON_NOVEDADES"]}
    }).lean();
    if(!envio||!envio.fechaRecepcion){
      throw fallo(404,"No se encontró la recepción.");
    }
    const articulo=envio.articulos.find(a=>
      String(a.articuloPedidoId)===String(articuloId)
    );
    if(!articulo||articulo.cantidadRecibida<=0){
      throw fallo(404,"No se encontró el artículo recibido.");
    }
    const fecha=new Date(`${diaRealPedido(envio.fechaRecepcion)}T00:00:00.000Z`);
    const entradas=await Entrada.find({
      productoId:articulo.productoId,
      sede:TIENDITA,
      fecha,
      observacion:"PRODUCCIÓN DEL MONASTERIO",
      pedidoId:null,
      despachoPedidoId:null,
      articuloPedidoId:null,
      gastoId:null,
      loteId:null,
      produccionId:null,
      envioId:null,
      movimientoHuevosId:null,
      cierre:{$ne:"S"}
    }).lean();
    const documentos=await DocumentoInventario.find({
      tipo:"ENTRADA",
      sede:TIENDITA,
      fecha,
      motivo:"PRODUCCIÓN DEL MONASTERIO",
      "detalles.entradaId":{$in:entradas.map(e=>e._id)}
    }).lean();
    const resultados=entradas.map(e=>{
      const asociados=documentos.filter(d=>
        d.detalles.some(a=>String(a.entradaId)===String(e._id))
      );
      const documento=asociados.length===1?asociados[0]:null;
      return {
        entradaId:e._id,
        codigo:e.codigo,
        cantidad:e.cantidad,
        fecha:diaRealPedido(envio.fechaRecepcion),
        documentoId:documento?._id||null,
        referencia:documento?.referencia||"",
        estadoDocumento:documento?.estado||"SIN_DOCUMENTO",
        compatible:e.cantidad===articulo.cantidadRecibida&&
          !!documento&&documento.estado==="PENDIENTE"&&
          documento.cierre!=="S"
      };
    });
    return res.json({ok:true,entradas:resultados});
  }catch(error){
    return responderErrorPedido(res,error);
  }
}

// REGULARIZAR ENTRADAS DE PEDIDOS ANTERIORES
export async function regularizarEntradasPedido(req,res){
  try{
    const responsable=comprobarAdministradoraPedidos(req);
    const datos=req.body||{};
    const motivo=textoPedido(datos.motivo,500,true);
    const envioId=validarIdPedido(req.params.envioId);
    if(datos.confirmado!==true){
      throw fallo(400,"Debe confirmar que revisó las entradas existentes.");
    }
    if(!Array.isArray(datos.articulos)||!datos.articulos.length||datos.articulos.length>100){
      throw fallo(400,"Seleccione los artículos que desea regularizar.");
    }
    const resultado=await transaccionPedido(async session=>{
      const pedido=await obtenerPedidoInterno(req.params.id,session);
      comprobarOrigenPedido(pedido,TIENDITA);
      if(pedido.estado==="CANCELADO"){
        throw fallo(409,"No puede regularizar un pedido cancelado.");
      }
      const envio=await EnvioPedido.findOne({
        _id:envioId,
        pedidoId:pedido._id,
        sedeDestino:TIENDITA,
        estado:{$in:["RECIBIDO","RECIBIDO_CON_NOVEDADES"]}
      }).session(session);
      if(!envio||!envio.fechaRecepcion){
        throw fallo(404,"No se encontró la recepción del pedido.");
      }
      if(!Number.isSafeInteger(datos.version)||datos.version!==envio.__v){
        throw fallo(409,"El despacho fue actualizado. Consulte nuevamente.");
      }
      const dia=diaRealPedido(envio.fechaRecepcion);
      const fecha=new Date(`${dia}T00:00:00.000Z`);
      const motivoEntrada="PRODUCCIÓN DEL MONASTERIO";
      await bloquearFechasPedido([{fecha:dia,sede:TIENDITA}],session);
      const documentos=await DocumentoInventario.find({
        tipo:"ENTRADA",
        sede:TIENDITA,
        fecha,
        motivo:motivoEntrada
      }).session(session);
      if(documentos.length>1){
        throw fallo(409,"Existen varios documentos de producción para esta fecha. Revise el inventario.");
      }
      let documento=documentos[0]||null;
      if(documento){
        if(documento.cierre==="S"){
          throw fallo(423,"La entrada pertenece a un período cerrado.");
        }
        if(documento.estado!=="PENDIENTE"){
          throw fallo(409,`Debe reabrir la entrada ${documento.referencia} antes de regularizar.`);
        }
      }
      const antes=documento?.toObject()||null;
      const config=await configuracionHuevos(session);
      const idsHuevos=config?[
        config.productoMonasterioId,
        config.productoTienditaId
      ].map(String):[];
      const identificadores=new Set();
      const cambios=[];
      const generar=[];
      for(const dato of datos.articulos){
        if(!dato||typeof dato!=="object"||Array.isArray(dato)){
          throw fallo(400,"Artículo inválido.");
        }
        const articuloId=validarIdPedido(dato.articuloPedidoId);
        if(identificadores.has(String(articuloId))){
          throw fallo(400,"No puede repetir artículos.");
        }
        identificadores.add(String(articuloId));
        const articulo=envio.articulos.find(a=>
          String(a.articuloPedidoId)===String(articuloId)
        );
        if(!articulo||articulo.cantidadRecibida<=0){
          throw fallo(409,"El artículo no tiene cantidades recibidas.");
        }
        const articuloPedido=buscarArticuloPedido(pedido,articuloId);
        if(String(articuloPedido.productoId)!==String(articulo.productoId)){
          throw fallo(409,"El producto del pedido no coincide con el despacho.");
        }
        const producto=await Producto.findOne({
          _id:articulo.productoId,
          ...filtroProductosPedido(TIENDITA)
        }).session(session);
        if(!producto){
          throw fallo(409,`El producto ${articulo.codigo} no existe en la Tiendita.`);
        }
        const especial=await Entrada.exists({
          productoId:producto._id,
          $or:[
            {loteId:{$ne:null}},
            {produccionId:{$ne:null}},
            {envioId:{$ne:null}}
          ]
        }).session(session);
        if(especial||idsHuevos.includes(String(producto._id))){
          throw fallo(409,`${producto.descripcion} requiere su control especial de inventario.`);
        }
        const existente=await Entrada.exists({
          despachoPedidoId:envio._id,
          articuloPedidoId:articuloId
        }).session(session);
        if(existente){
          throw fallo(409,`${producto.descripcion} ya tiene una entrada vinculada.`);
        }
        const vinculacion={
          pedidoId:pedido._id,
          despachoPedidoId:envio._id,
          articuloPedidoId:articuloPedido._id,
          numeroPedido:pedido.numero,
          numeroDespachoPedido:envio.numeroEnvio
        };
        if(dato.accion==="GENERAR"){
          generar.push({
            articuloPedidoId:articuloPedido._id,
            cantidadRecibida:articulo.cantidadRecibida
          });
          cambios.push({
            accion:"GENERAR",
            ...vinculacion,
            codigo:producto.codigo,
            descripcion:producto.descripcion,
            cantidad:articulo.cantidadRecibida
          });
        }else if(dato.accion==="VINCULAR"){
          const entradaId=validarIdPedido(dato.entradaId);
          if(!documento){
            throw fallo(409,"No existe un documento de inventario para vincular.");
          }
          const entrada=await Entrada.findOne({
            _id:entradaId,
            productoId:producto._id,
            codigo:producto.codigo,
            sede:TIENDITA,
            fecha,
            observacion:motivoEntrada,
            cantidad:articulo.cantidadRecibida,
            pedidoId:null,
            despachoPedidoId:null,
            articuloPedidoId:null,
            gastoId:null,
            loteId:null,
            produccionId:null,
            envioId:null,
            movimientoHuevosId:null,
            grupoGallinasId:null,
            conciliacionHuevosId:null,
            huevosUnidades:{$exists:false},
            cierre:{$ne:"S"}
          }).session(session);
          if(!entrada){
            throw fallo(409,"La entrada seleccionada no es compatible o ya fue vinculada.");
          }
          const asociados=await DocumentoInventario.find({
            "detalles.entradaId":entrada._id
          }).session(session).lean();
          if(asociados.length!==1||String(asociados[0]._id)!==String(documento._id)){
            throw fallo(409,"La entrada no pertenece exclusivamente al documento seleccionado.");
          }
          const filas=documento.detalles.filter(d=>
            String(d.entradaId)===String(entrada._id)
          );
          const fila=filas[0];
          if(filas.length!==1||!fila||
            fila.pedidoId||fila.despachoPedidoId||fila.articuloPedidoId||
            String(fila.productoId)!==String(producto._id)||
            fila.codigo!==entrada.codigo||
            fila.cantidad!==entrada.cantidad||
            fila.categoria!==entrada.categoria){
            throw fallo(409,"El detalle del documento no coincide con la entrada.");
          }
          await Producto.updateOne(
            {_id:producto._id},
            {$inc:{__v:1}},
            {session}
          );
          entrada.set({
            ...vinculacion,
            responsableRecepcion:envio.responsableRecepcion||responsable
          });
          await entrada.save({session});
          fila.set(vinculacion);
          cambios.push({
            accion:"VINCULAR",
            ...vinculacion,
            entradaId:entrada._id,
            codigo:producto.codigo,
            descripcion:producto.descripcion,
            cantidad:entrada.cantidad
          });
        }else{
          throw fallo(400,"Seleccione GENERAR o VINCULAR.");
        }
      }
      // GUARDAR LAS VINCULACIONES SIN ALTERAR EXISTENCIAS
      if(documento&&documento.isModified()){
        await documento.save({session});
      }
      // GENERAR ÚNICAMENTE LAS ENTRADAS FALTANTES
      if(generar.length){
        await generarEntradasRecepcionPedido(
          pedido,
          envio,
          generar,
          envio.responsableRecepcion||responsable,
          envio.fechaRecepcion,
          session,
        {req,regularizacion:true,autorizacion:{confirmar:datos.confirmado,motivo}}
        );
      }
      documento=await DocumentoInventario.findOne({
        tipo:"ENTRADA",
        sede:TIENDITA,
        fecha,
        motivo:motivoEntrada
      }).session(session);
      // COMPROBAR QUE TODOS LOS ARTÍCULOS QUEDARON VINCULADOS
      for(const cambio of cambios){
        const entrada=await Entrada.findOne({
          despachoPedidoId:envio._id,
          articuloPedidoId:cambio.articuloPedidoId
        }).session(session);
        if(!entrada||entrada.cantidad!==cambio.cantidad||
          !documento?.detalles.some(d=>
            String(d.entradaId)===String(entrada._id)
          )){
          throw fallo(409,"No se completó la regularización de todos los artículos.");
        }
        cambio.entradaId=entrada._id;
      }
      // REGISTRAR HISTORIAL DEL PEDIDO
      registrarHistorialPedido(pedido,{
        accion:"REGULARIZACION_ENTRADAS",
        sede:TIENDITA,
        responsable,
        estadoAnterior:pedido.estado,
        estadoNuevo:pedido.estado,
        observaciones:motivo,
        cambios:{
          envioId:envio._id,
          numeroEnvio:envio.numeroEnvio,
          fechaRecepcion:envio.fechaRecepcion,
          documentoId:documento._id,
          referencia:documento.referencia,
          articulos:cambios
        }
      });
      await pedido.save({session});
      // AUDITORÍA DE INVENTARIO
      await mongoose.connection.db
        .collection("auditoriaDocumentosInventario")
        .insertOne({
          documentoId:documento._id,
          referencia:documento.referencia,
          accion:"REGULARIZACION_ENTRADAS_PEDIDO",
          usuarioId:responsable.usuarioId,
          fecha:new Date(),
          motivo,
          pedidoId:pedido._id,
          despachoPedidoId:envio._id,
          antes,
          despues:documento.toObject(),
          cambios
        },{session});
      return {
        referencia:documento.referencia,
        fecha:dia,
        generadas:cambios.filter(c=>c.accion==="GENERAR").length,
        vinculadas:cambios.filter(c=>c.accion==="VINCULAR").length,
        cambios
      };
    });
    return res.json({
      ok:true,
      mensaje:"Entradas regularizadas correctamente.",
      ...resultado
    });
  }catch(error){
    return responderErrorPedido(res,error);
  }
}
// BÚSQUEDA DIRECTA POR NÚMERO PARA FACTURAR
export async function pedidoParaFacturar(req,res){
  try{
    const sede=sedeOperacionPedido(req);
    const texto=String(req.params.numero||"").trim();
    if(!/^(?:PED-)?\d+$/i.test(texto))throw fallo(400,"Ingrese un número de pedido válido.");
    const numero=Number(texto.replace(/^PED-/i,""));
    if(!Number.isSafeInteger(numero)||numero<=0)throw fallo(400,"Número de pedido inválido.");
    const p=await Pedido.findOne({numero,estado:{$ne:"CANCELADO"}}).lean();
    if(!p||(entregaDirectaRubio(p)?MONASTERIO:TIENDITA)!==sede)
      throw fallo(404,"No se encontró un pedido disponible para facturar en esta sede.");
    if(sede===MONASTERIO&&p.sedeOrigen!==MONASTERIO&&!p.fechaEnvioMonasterio)
      throw fallo(404,"El pedido aún no está disponible en el Monasterio.");
    const f=await facturacionPedido(p);
    return res.json({ok:true,pedido:{id:String(p._id),numero:formatoNumeroPedido(p.numero),cliente:p.cliente,
      clienteId:p.clienteId||null,sede,pendientes:f.pendientesFacturar,facturas:f.facturas}});
  }catch(error){return responderErrorPedido(res,error);}
}

// BÚSQUEDA DIRECTA POR FACTURA PARA CREAR PEDIDO
export async function consultarFacturaOrigen(req,res){
  try{
    const sede=sedeOperacionPedido(req);
    const venta=await buscarVentaCredito(Number(req.params.factura),sede,null,{obligatoria:true});
    const origen=await opcionesFacturaOrigen(venta,sede,null,req);
    return res.json({ok:true,origen});
  }catch(error){return responderErrorPedido(res,error);}
}
