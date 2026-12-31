import mongoose from "mongoose";
import { createHash } from "node:crypto";
import {actualizarEstadoCredito} from "../utils/saldoCredito.js";
import {ventaVinculada,vincularVentaPedido} from "../utils/facturacionPedidos.js";
import Ventas from "../models/dbVentas.js";
import Vendidos from "../models/dbVendidos.js";
import Moneda,{normalizarPagoPaypal} from "../models/dbMoneda.js";
import Producto from "../models/Producto.js";
import Tasas from "../models/dbTasas.js";
import Contador from "../models/Contador.js";
import {
  diaComercial, 
  fallo,
  responderFallo
} from "../utils/controlCaja.js";

import {
  prepararVentaHuevos
} from "../utils/ventaHuevosConAlerta.js";

import {
  advertenciasInventarioVenta
} from "../utils/advertenciasInventarioVenta.js";

async function protegerVentasPollos({factura,sede,session}){
  if(factura===undefined||factura===null)return;
  const filtroSede=sede==="MONASTERIO"?{sede}:{$or:[{sede:"TIENDITA"},{sede:{$exists:false}}]};
  const vinculados=await Vendidos.findOne({
    ...filtroSede,
    factura,
    loteId:{$exists:true,$ne:null}
  }).select("_id").session(session).lean();
  if(vinculados){
    throw fallo(409,"Esta factura contiene ventas de pollo vinculadas a un lote. Su modificación requiere una conciliación administrativa.");
  }
}

const porSede = (sede) =>
  sede === "MONASTERIO"
    ? { sede }
    : {
        $or: [
          { sede: "TIENDITA" },
          { sede: { $exists: false } }
        ]
      };

const montos=[
  "efectivoP",
  "transferenciaP",
  "efectivoBs",
  "transferenciaBs",
  "puntoBs",
  "pagomovilBs",
  "efectivoD",
  "zelle",
  "paypal",
  "binanceUSDT"
];

const referencias=[
  "referenciaP",
  "bancoP",
  "referenciaTBs",
  "bancoTBs",
  "refPunto",
  "lotePunto",
  "referenciaPMBs",
  "bancoPMBs",
  "referenciaZ",
  "bancoZ",
  "referenciaPaypal",
  "referenciaBinance"
];

const redondear = (valor) =>
  Math.round(
    (valor + Number.EPSILON) * 100
  ) / 100;

// VALIDAR NÚMEROS
function numero(
  valor,
  nombre,
  minimo = 0,
  maximo = Infinity
) {
  if (
    typeof valor !== "number" ||
    !Number.isFinite(valor) ||
    valor < minimo ||
    valor > maximo
  ) {
    throw fallo(
      400,
      `${nombre} inválido`
    );
  }

  return valor;
}

// PREPARAR EL PAGO O EL VUELTO

function prepararMoneda(datos, venta, operacion) {
  if (!datos || typeof datos !== "object" || Array.isArray(datos)) {
    throw fallo(400, "Pago inválido");
  }

  if (
    diaComercial(datos.fecha) !== diaComercial(venta.fecha) ||
    datos.sede !== venta.sede
  ) {
    throw fallo(409, "El pago preparado corresponde a otra fecha o sede. Confírmelo de nuevo.");
  }

  const salida = {
    fecha: venta.fecha,
    sede: venta.sede,
    factura: venta.factura,
    operacion,
    total: 0,
    tasaUSDT: 1
  };

  for (const campo of montos) {
    const valor = datos[campo] ?? 0;

    if (operacion === "VUELTOS") {
      numero(valor, campo, -Infinity, 0);

      if (
        !["efectivoP", "efectivoBs", "efectivoD"].includes(campo) &&
        valor !== 0
      ) {
        throw fallo(400, "El vuelto solo admite efectivo");
      }
    } else {
      numero(valor, campo);
    }

    salida[campo] = valor;
  }

  for (const campo of referencias) {
    const valor = datos[campo] ?? "";

    if (!["string", "number"].includes(typeof valor)) {
      throw fallo(400, "Referencia inválida");
    }

    salida[campo] = String(valor).trim();
  }

  if (operacion !== "VUELTOS") {
    if (salida.puntoBs > 0 && (!salida.refPunto || !salida.lotePunto)) {
      throw fallo(400, "Faltan referencia o lote del punto");
    }

    if (salida.transferenciaP > 0 && (!salida.referenciaP || !salida.bancoP)) {
      throw fallo(400, "Faltan referencia o banco de la transferencia COP");
    }

    if (salida.binanceUSDT > 0) {
      if (!salida.referenciaBinance) {
        throw fallo(400, "Debe ingresar la referencia del pago por Binance");
      }

      if (datos.tasaUSDT !== undefined && datos.tasaUSDT !== 1) {
        throw fallo(400, "La tasa comercial de USDT no coincide");
      }
    } else {
      salida.referenciaBinance = "";
    }
  } else {
    salida.referenciaBinance = "";
  }

  Object.assign(salida,normalizarPagoPaypal(salida));
  return salida;
}


// COMPROBAR UN PAGO O VUELTO EXISTENTE
async function movimientoAnterior(
  id,
  venta,
  esVuelto,
  session
) {
  if (!id) return null;

  if (
    typeof id !== "string" ||
    !/^[a-f\d]{24}$/i.test(id)
  ) {
    throw fallo(
      400,
      "ID de pago inválido"
    );
  }

  const movimiento = await Moneda
    .findById(id)
    .session(session);

  if (
    !movimiento ||
    Number(movimiento.factura) !== Number(venta.factura) ||
    (movimiento.sede || "TIENDITA") !== venta.sede ||
    (movimiento.operacion === "VUELTOS") !== esVuelto
  ) {
    throw fallo(
      409,
      "El pago o vuelto no pertenece a esta factura"
    );
  }

  return movimiento;
}

// CONSERVAR EL COSTO HISTÓRICO AL CORREGIR
function obtenerCostoGuardado(renglon) {
  const resultado = {};

  if (
    renglon.origenProducto === "COMPRADO" ||
    renglon.origenProducto === "PRODUCCION_MONASTERIO"
  ) {
    resultado.origenProducto =
      renglon.origenProducto;
  }

  if (
    typeof renglon.costoUnitarioUSD === "number" &&
    Number.isFinite(renglon.costoUnitarioUSD) &&
    renglon.costoUnitarioUSD >= 0
  ) {
    resultado.costoUnitarioUSD =
      renglon.costoUnitarioUSD;
  }

  return resultado;
}

// FECHA ACTUAL DE VENEZUELA
function fechaActualVenezuela() {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Caracas",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const obtener = (tipo) =>
    partes.find(
      (parte) => parte.type === tipo
    ).value;

  return (
    `${obtener("year")}-` +
    `${obtener("month")}-` +
    `${obtener("day")}`
  );
}
export async function guardarOperacionCompleta(req, res) {
  try {
    const session = req.cajaMongo;

    if (!session?.inTransaction()) {
      throw fallo(
        500,
        "Falta la protección transaccional"
      );
    }

    const body = req.body || {};
    const datos = body.venta || {};
    if(body.pedidoId!=null&&(
      typeof body.pedidoId!=="string"||
      !/^[a-f\d]{24}$/i.test(body.pedidoId)
    )){
      throw fallo(400,"Pedido inválido.");
    }

    if (
      typeof body.operacionId !== "string" ||
      !/^[a-f\d-]{36}$/i.test(body.operacionId)
    ) {
      throw fallo(
        400,
        "Identificador de operación inválido"
      );
    }

    if (
      typeof body.sinPago !== "boolean" ||
      typeof body.modoCredito !== "boolean"
    ) {
      throw fallo(
        400,
        "Modalidad inválida"
      );
    }

    const hash = createHash("sha256")
      .update(
        `${req.usuarioCaja._id}:${body.operacionId}`
      )
      .digest("hex");

    const nuevaId = new mongoose.Types.ObjectId(
      hash.slice(0, 24)
    );

    const id = body.ventaId || nuevaId;

    // RECONOCER UNA OPERACIÓN YA CONFIRMADA
    const aplicada = await Ventas.collection.findOne(
      {
        _id: new mongoose.Types.ObjectId(id),
        ultimaOperacionId: body.operacionId,
        ultimaOperacionUsuario: req.usuarioCaja._id
      },
      { session }
    );

    if (aplicada) {
  return res.json({
    ok: true,
    factura: aplicada.factura,
    idVenta: aplicada._id,
    versionVenta:aplicada.__v||0,
    repetida: true,
    advertencias:
      aplicada.ultimaOperacionAlertas || []
  });
}

    let venta = body.ventaId
      ? await Ventas
          .findById(body.ventaId)
          .session(session)
      : null;

    if (body.ventaId && !venta) {
      throw fallo(
        404,
        "Venta no encontrada"
      );
    }

    if (
      venta &&
      (
        !Number.isInteger(body.versionVenta) ||
        body.versionVenta !== Number(venta.__v || 0)
      )
    ) {
      throw fallo(
        409,
        "La venta cambió desde que se consultó. " +
        "Vuelva a cargarla."
      );
    }

    const sede = datos.sede || "TIENDITA";

    if (
      venta &&
      (venta.sede || "TIENDITA") !== sede
    ) {
      throw fallo(
        400,
        "No se puede cambiar la sede de una factura"
      );
    }

    const fecha = new Date(
      `${diaComercial(datos.fecha)}T00:00:00.000Z`
    );

    if (
      typeof datos.cliente !== "string" ||
      !datos.cliente.trim() ||
      typeof datos.hora !== "string" ||
      !datos.hora.trim()
    ) {
      throw fallo(
        400,
        "Faltan cliente u hora"
      );
    }

    const IVA = numero(
      datos.IVA,
      "IVA",
      0,
      100
    );

    if (
      !Array.isArray(body.items) ||
      !body.items.length ||
      body.items.length > 1000
    ) {
      throw fallo(
        400,
        "La factura debe contener productos"
      );
    }

    // CONSERVAR LOS COSTOS Y LA PROCEDENCIA ANTERIORES
    const costosAnteriores = new Map();
    let renglonesAnterioresHuevos = [];

    if (venta) {
      const anteriores = await Vendidos
        .find({
          factura: venta.factura,
          ...porSede(sede)
        })
        .session(session)
        .lean();

        if(anteriores.some(a=>a.entregasPedido?.length)){
          throw fallo(409,"La factura tiene entregas de pedidos registradas. Requiere revisión administrativa.");
          }
          if(venta.estado==="CREDITO"&&anteriores.some(a=>a.descuentaInventario!==false)){
          throw fallo(409,"La factura tiene un descuento histórico de inventario por revisar.");
          }

      renglonesAnterioresHuevos = anteriores;

      for (const renglon of anteriores) {
        const productoId = String(
          renglon.productoId
        );

        const costo = obtenerCostoGuardado(renglon);

        if (costosAnteriores.has(productoId)) {
          const anterior = costosAnteriores.get(
            productoId
          );

          if (
            anterior.origenProducto !== costo.origenProducto ||
            anterior.costoUnitarioUSD !== costo.costoUnitarioUSD
          ) {
            throw fallo(
              409,
              "La factura contiene el mismo producto con " +
              "costos históricos distintos. Debe revisarse " +
              "antes de reemplazar sus renglones."
            );
          }
        }

        costosAnteriores.set(
          productoId,
          costo
        );
      }
    }

    if(venta&&await ventaVinculada(venta._id,session)){
      throw fallo(409,"La factura está vinculada a un pedido. Su corrección requiere revisión administrativa.");
    }
    if((body.pedidoId||body.items.some(i=>i?.pedidoId!=null))&&venta){
      throw fallo(409,"Vincule la factura existente desde Pedidos.");
    }

    const esVentaNueva = !venta;

    const puedeTomarCostoActual =
      esVentaNueva &&
      diaComercial(fecha) === fechaActualVenezuela();

      const entregasAnteriores = new Map();

for (const anterior of renglonesAnterioresHuevos) {
  const clave = String(anterior.productoId);
  const descontar =
    anterior.descuentaInventario !== false;

  if (
    entregasAnteriores.has(clave) &&
    entregasAnteriores.get(clave) !== descontar
  ) {
    throw fallo(
      409,
      "La factura combina apartados y entregas " +
      "del mismo producto. Debe revisarse " +
      "antes de modificarla."
    );
  }

  entregasAnteriores.set(clave, descontar);
}

    const lineas = [];
    const pedidosPorRenglon=new Map();
    let subtotal = 0;

    // VALIDAR Y PREPARAR CADA PRODUCTO
    for (const item of body.items) {
      if (
        !item ||
        typeof item.productoId !== "string" ||
        !/^[a-f\d]{24}$/i.test(item.productoId)
      ) {
        throw fallo(
          400,
          "Producto inválido"
        );
      }

      const producto = await Producto
        .findById(item.productoId)
        .session(session);

      if (!producto) {
        throw fallo(
          404,
          "Producto no encontrado"
        );
      }

      if ((producto.sede || "TIENDITA") !== sede) {
        throw fallo(
          400,
          "El producto no pertenece a la sede de la venta."
        );
      }

      const cantidad = numero(
        item.cantidad,
        "Cantidad",
        Number.MIN_VALUE
      );

      const precio = numero(
        item.precio,
        "Precio"
      );

      const dscto = numero(
        item.dscto ?? 0,
        "Descuento",
        0,
        100
      );

      const total =
        cantidad * precio * (1 - dscto / 100);

      if (!Number.isFinite(total)) {
        throw fallo(
          400,
          "Total de producto inválido"
        );
      }

      if (
        Math.abs(
          numero(item.total, "Total de producto") -
          total
        ) > 0.02
      ) {
        throw fallo(
          409,
          "Cambió el total de un producto. Revise la factura."
        );
      }

      subtotal += total;

      // PARTICIPACIÓN ENTRE SEDES
      const generaParticipacion = Boolean(
        producto.generaParticipacion
      );

      const beneficiarioParticipacion =
        generaParticipacion
          ? producto.beneficiarioParticipacion || "NINGUNO"
          : "NINGUNO";

      const tipoParticipacion =
        generaParticipacion
          ? producto.tipoParticipacion || "NINGUNA"
          : "NINGUNA";

      const valorParticipacion =
        generaParticipacion
          ? Number(producto.valorParticipacion || 0)
          : 0;

      let montoParticipacion = 0;

      if (tipoParticipacion === "PORCENTAJE") {
        montoParticipacion =
          total * valorParticipacion / 100;
      }

      if (tipoParticipacion === "MONTO_FIJO") {
        montoParticipacion =
          cantidad * valorParticipacion;
      }

      montoParticipacion = redondear(
        montoParticipacion
      );

      // COSTO HISTÓRICO DEL PRODUCTO
      let datosCosto = {};

      const productoIdTexto = String(
        producto._id
      );

      if (costosAnteriores.has(productoIdTexto)) {
        datosCosto = costosAnteriores.get(
          productoIdTexto
        );
      } else if (puedeTomarCostoActual) {
        datosCosto.origenProducto =
          producto.origen || "COMPRADO";

        if (
          datosCosto.origenProducto === "COMPRADO"
        ) {
          const costo = producto.costo;

          if (
            typeof costo === "number" &&
            Number.isFinite(costo) &&
            costo > 0
          ) {
            datosCosto.costoUnitarioUSD = costo;
          }
        }
      }

      const pedidoId=item.pedidoId??body.pedidoId??null;
      if(pedidoId!==null&&(typeof pedidoId!=="string"||!/^[a-f\d]{24}$/i.test(pedidoId)||(body.pedidoId&&pedidoId!==body.pedidoId)))throw fallo(400,"Pedido inválido en el artículo.");
      if(pedidoId&&(!Number.isSafeInteger(Math.round(cantidad*1e6))||Math.round(cantidad*1e6)/1e6!==cantidad))throw fallo(400,"La cantidad del pedido admite hasta seis decimales.");
      const renglonId=new mongoose.Types.ObjectId();
      if(pedidoId)pedidosPorRenglon.set(String(renglonId),pedidoId);
      lineas.push({
  _id:renglonId,
  ...datosCosto,

  descuentaInventario: pedidoId||body.sinPago||body.modoCredito
    ? false
    : (
        entregasAnteriores.get(
          String(producto._id)
        ) ?? true
      ),
        productoId: producto._id,
        cantidad,
        precio,
        dscto,
        total,
        sede,
        actividadProductiva:
          producto.actividadProductiva || null,
        generaParticipacion,
        beneficiarioParticipacion,
        tipoParticipacion,
        valorParticipacion,
        montoParticipacion
      });
    }

    // COMPROBAR Y ASIGNAR LOS HUEVOS POR GRUPO
    const advertenciasHuevos = await prepararVentaHuevos({
  lineas,
  anteriores: renglonesAnterioresHuevos,
  factura: venta?.factura,
  sede,
  fecha: diaComercial(fecha),
  fechaAnterior: venta?.fecha,
  session
});

const advertencias = [
  ...advertenciasHuevos,

  ...await advertenciasInventarioVenta(
    lineas,
    sede,
    diaComercial(fecha),
    venta?.factura,
    session
  )
];

    const total = subtotal * (1 + IVA / 100);

    numero(
      total,
      "Total de factura",
      Number.MIN_VALUE
    );

    if (
      Math.abs(
        numero(datos.total, "Total enviado") -
        total
      ) > 0.02 ||
      Math.abs(
        numero(datos.subtotal, "Subtotal enviado") -
        subtotal
      ) > 0.02
    ) {
      throw fallo(
        409,
        "Los totales de la factura no coinciden"
      );
    }
        let factura = venta?.factura;

    // ASIGNAR NÚMERO A UNA FACTURA NUEVA
    if (!venta) {
      const contador = await Contador.findOneAndUpdate(
        {
          tipo: sede === "MONASTERIO"
            ? "FACTURA_MONASTERIO"
            : "FACTURA_TIENDITA"
        },
        {
          $inc: { valor: 1 }
        },
        {
          new: true,
          upsert: true,
          setDefaultsOnInsert: true,
          session
        }
      );

      factura = contador.valor;

      const duplicada = await Ventas
        .findOne({
          factura,
          ...porSede(sede)
        })
        .session(session);

      if (duplicada) {
        throw fallo(
          409,
          "La numeración del contador necesita revisión. " +
          "No se guardó la operación."
        );
      }

      venta = new Ventas({
        _id: nuevaId
      });
    }

    const existente = !venta.isNew;

    venta.set({
      factura,
      cliente: datos.cliente,
      fecha,
      hora: datos.hora,
      subtotal,
      IVA,
      total,

      usuario: existente
        ? venta.usuario
        : req.usuarioCaja.nombre ||
          req.usuarioCaja.usuario,

      estado: body.sinPago || body.modoCredito
        ? "CREDITO"
        : "CONTADO",

      origenCredito:Boolean(
      body.sinPago||
      body.modoCredito||
      venta.origenCredito||
      venta.estado==="CREDITO"
    ),

      sede,
      tipoMovimiento: "VENTA"
    });

    let pago = null;
    let vuelto = null;

    const pagosPrevios = existente
      ? await Moneda
          .find({
            factura,
            ...porSede(sede)
          })
          .session(session)
      : [];

    if (body.sinPago) {
      if (pagosPrevios.length) {
        throw fallo(
          409,
          "La factura ya tiene pagos. No puede guardarse " +
          "como factura sin pago."
        );
      }
    } else {
      if (
        !existente &&
        (body.idPago || body.idVuelto)
      ) {
        throw fallo(
          409,
          "Una venta nueva no puede reutilizar " +
          "pagos de otra factura"
        );
      }

      const pagoAnterior = await movimientoAnterior(
        body.idPago,
        venta,
        false,
        session
      );

      const vueltoAnterior = await movimientoAnterior(
        body.idVuelto,
        venta,
        true,
        session
      );

      const idsPermitidos = [
        String(body.idPago || ""),
        String(body.idVuelto || "")
      ];

      if (
        pagosPrevios.some(
          (movimiento) =>
            !idsPermitidos.includes(
              String(movimiento._id)
            )
        )
      ) {
        throw fallo(
          409,
          "Hay otros movimientos en esta factura. " +
          "Revísela desde el módulo de créditos " +
          "antes de reemplazarla."
        );
      }

      const pagoDatos = prepararMoneda(
        body.pago,
        venta,
        body.modoCredito
          ? "ABONO DE CREDITO"
          : "VENTA"
      );

      const vueltoDatos = body.vuelto
        ? prepararMoneda(
            body.vuelto,
            venta,
            "VUELTOS"
          )
        : null;

      // CONSULTAR LAS TASAS DE LA FECHA DE LA VENTA
      const inicio = new Date(
        `${diaComercial(fecha)}T00:00:00.000Z`
      );

      const fin = new Date(
        inicio.getTime() + 86400000
      );

      const tasa = await Tasas
        .findOne({
          fecha: {
            $gte: inicio,
            $lt: fin
          },
          ...porSede(sede)
        })
        .session(session);

      if (
        !tasa ||
        !(Number(tasa.tasaP) > 0) ||
        !(Number(tasa.tasaD) > 0)
      ) {
        throw fallo(
          409,
          "No hay tasas válidas para el día de la venta"
        );
      }

      
const aUSD = (movimiento) => {
  if (!movimiento) return 0;

  const dolares =
    Number(movimiento.efectivoD || 0) +
    Number(movimiento.zelle || 0) +
    Number(movimiento.paypal || 0);

  const pesos =
    Number(movimiento.efectivoP || 0) +
    Number(movimiento.transferenciaP || 0);

  const bolivares =
    Number(movimiento.efectivoBs || 0) +
    Number(movimiento.transferenciaBs || 0) +
    Number(movimiento.puntoBs || 0) +
    Number(movimiento.pagomovilBs || 0);

  const binance =
    Number(movimiento.binanceUSDT || 0) *
    Number(movimiento.tasaUSDT ?? 1);

  return (
    dolares +
    pesos / Number(tasa.tasaP) +
    bolivares / Number(tasa.tasaD) +
    binance
  );
};


      const neto =
        aUSD(pagoDatos) +
        aUSD(vueltoDatos);

      if (
        !Number.isFinite(neto) ||
        neto <= 0 ||
        neto > total + 0.250001 ||
        (
          !body.modoCredito &&
          Math.abs(neto - total) > 0.250001
        )
      ) {
        throw fallo(
          409,
          "El pago neto no cuadra con la factura " +
          "y las tasas del día"
        );
      }

      pagoDatos.total = body.modoCredito
        ? neto
        : total;

      
if (pagoDatos.binanceUSDT > 0) {
  const filtroBinance = {
    referenciaBinance: pagoDatos.referenciaBinance,
    binanceUSDT: { $gt: 0 }
  };

  if (pagoAnterior) {
    filtroBinance._id = { $ne: pagoAnterior._id };
  }

  const binanceDuplicado = await Moneda
    .findOne(filtroBinance)
    .session(session);

  if (binanceDuplicado) {
    throw fallo(409, "Esta referencia de Binance ya está registrada en otro pago.");
  }
}

pago = pagoAnterior || new Moneda();

pago.set(pagoDatos);


      await pago.save({ session });

      if (vueltoDatos) {
        vuelto = vueltoAnterior || new Moneda();

        vuelto.set(vueltoDatos);

        await vuelto.save({ session });
      } else if (vueltoAnterior) {
        await Moneda
          .deleteOne({
            _id: vueltoAnterior._id
          })
          .session(session);
      }
    }
        // GUARDAR LA FACTURA
    if (existente) {
      venta.increment();
    }

    await venta.save({ session });

    // REEMPLAZAR LOS RENGLONES AL CORREGIR UNA VENTA
if(existente){
  await protegerVentasPollos({factura,sede,session});
  await Vendidos.deleteMany({
    factura,
    ...porSede(sede)
  }).session(session);
}

    // GUARDAR PRODUCTOS, COSTOS Y ASIGNACIONES DE HUEVOS
    const selecciones=new Map();
    for (const linea of lineas) {
      const guardado=await new Vendidos({
        ...linea,
        factura
      }).save({ session });
      const pedidoId=pedidosPorRenglon.get(String(guardado._id));
      if(pedidoId){
        if(!selecciones.has(pedidoId))selecciones.set(pedidoId,new Map());
        selecciones.get(pedidoId).set(String(guardado._id),guardado.cantidad);
      }
    }
    if([...selecciones.values()].reduce((n,m)=>n+m.size,0)!==pedidosPorRenglon.size)throw fallo(409,"No se pudieron identificar los artículos de los pedidos.");

    if(venta.origenCredito){
  const credito=await actualizarEstadoCredito(
    venta.toObject(),session,{
      usuarioId:req.usuarioCaja?._id
    }
  );
  if(!credito?.verificable){
    throw fallo(409,credito?.mensaje||"No se pudo verificar el saldo de la factura.");
  }
}

let facturacion=null;
let versionConfirmada=venta.__v||0;

if(selecciones.size){
  const resultados=[];
  for(const [pedidoId,seleccion] of selecciones){
    const ventaConfirmada=await Ventas.findById(venta._id).session(session).lean();
    if(!ventaConfirmada)throw fallo(409,"No se pudo confirmar la factura.");
    resultados.push({pedidoId,facturacion:await vincularVentaPedido({
      pedidoId,venta:ventaConfirmada,req,session,nueva:true,seleccion
    })});
  }
  facturacion=resultados.length===1?resultados[0].facturacion:resultados;
}
if(venta.origenCredito||selecciones.size){
  const confirmada=await Ventas.findById(venta._id)
    .select("__v").session(session).lean();
  if(!confirmada){
    throw fallo(409,"No se pudo confirmar la versión de la factura.");
  }
  versionConfirmada=confirmada.__v||0;
}

    // IDENTIFICAR LA OPERACIÓN PARA RECONOCER REINTENTOS
    await Ventas.collection.updateOne(
  {
    _id: venta._id
  },
  {
    $set: {
      ultimaOperacionId: body.operacionId,
      ultimaOperacionUsuario: req.usuarioCaja._id,
      ultimaOperacionAlertas: advertencias
    }
  },
  {
    session
  }
);

// Conservar las alertas para revisión administrativa.
if (advertencias.length) {
  const alertaId = createHash("sha256")
    .update(
      "alerta-stock:" +
      venta._id +
      ":" +
      body.operacionId
    )
    .digest("hex");

  await mongoose.connection.db
    .collection("alertasInventarioVentas")
    .updateOne(
      {
        _id: alertaId
      },
      {
        $setOnInsert: {
          ventaId: venta._id,
          factura,
          sede,
          fechaVenta: fecha,
          registradoEl: new Date(),
          registradoPor: req.usuarioCaja._id,
          estado: "PENDIENTE",
          advertencias
        }
      },
      {
        upsert: true,
        session
      }
    );
}

    return res.json({
  ok: true,
  factura,
  idVenta: venta._id,
  idPago: pago?._id || null,
  idVuelto: vuelto?._id || null,
  versionVenta:versionConfirmada,
  facturacion,
  advertencias
});

  } catch (error) {
    if (
      error.code === 112 ||
      error.code === 11000 ||
      error.hasErrorLabel?.("TransientTransactionError") ||
      error.name === "VersionError"
    ) {
      return res.status(409).json({
        ok: false,
        mensaje:
          "La operación coincidió con otro cambio. " +
          "Actualice y vuelva a intentarlo."
      });
    }

    if (
      error.name === "ValidationError" ||
      error.name === "CastError"
    ) {
      return res.status(400).json({
        ok: false,
        mensaje:
          "Los datos no cumplen el modelo " +
          "de ventas o pagos"
      });
    }

    return responderFallo(res, error);
  }
}