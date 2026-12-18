import mongoose from "mongoose";
import Cliente from "../models/Cliente.js";
import Pedido from "../models/Pedido.js";
import Ventas from "../models/dbVentas.js";
import Vendidos from "../models/dbVendidos.js";
import {comprobarAcceso,validarSede,fallo} from "../utils/controlCaja.js";
import {entregaDirectaRubio} from "../utils/controlPedidos.js";
import {sedeCredito} from "../utils/saldoCredito.js";
import {distribuirFacturaPedido} from "../utils/facturacionPedidos.js";

// =========================================================
// VALIDAR FILTROS DE CONSULTA
// =========================================================
const id=v=>String(v??"");
const redondear=n=>Math.round(n*1e6)/1e6;
const escapar=v=>v.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
function fecha(valor){
  if(typeof valor!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(valor)){
    throw fallo(400,"Seleccione las fechas de consulta.");
  }
  const d=new Date(valor+"T00:00:00.000Z");
  if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==valor){
    throw fallo(400,"Fecha inválida.");
  }
  return d;
}
function entero(valor,defecto,maximo){
  if(valor===undefined)return defecto;
  if(typeof valor!=="string"||!/^\d+$/.test(valor)){
    throw fallo(400,"Paginación inválida.");
  }
  const n=Number(valor);
  if(!Number.isSafeInteger(n)||n<1||n>maximo){
    throw fallo(400,"Paginación inválida.");
  }
  return n;
}
function sumar(m,k,n){
  m.set(k,redondear((m.get(k)||0)+n));
}

// =========================================================
// IDENTIFICAR EL CLIENTE DEL PEDIDO
// =========================================================
async function clientePedido(pedido){
  if(pedido.clienteId){
    const cliente=await Cliente.findById(pedido.clienteId)
      .select("identificacion nombreCompleto").lean();
    if(cliente?.identificacion)return cliente;
    throw fallo(409,"El cliente asociado al pedido ya no está disponible.");
  }
  const nombre=String(pedido.cliente||"").trim();
  if(!nombre)throw fallo(409,"El pedido no tiene un cliente identificado.");
  const encontrados=await Cliente.find({
    nombreCompleto:new RegExp("^"+escapar(nombre)+"$","i")
  }).select("identificacion nombreCompleto").limit(2).lean();
  if(encontrados.length!==1||!encontrados[0].identificacion){
    throw fallo(409,"No se pudo identificar de forma única al cliente del pedido. Consulte la factura por número.");
  }
  return encontrados[0];
}

// =========================================================
// CALCULAR CANTIDADES DISPONIBLES PARA EL PEDIDO
// =========================================================
function candidata(pedido,venta,anteriores,vinculos){
  const otros=vinculos.filter(v=>id(v.ventaId||v._id)===id(venta._id));
  const otrosPedidos=new Set(
    otros.filter(v=>id(v.pedidoId)!==id(pedido._id))
      .map(v=>id(v.pedidoId))
  ).size;
  if(otros.some(v=>id(v.pedidoId)===id(pedido._id))){
    return {
      otrosPedidos,seleccionable:false,
      situacion:"YA VINCULADA",lineas:[]
    };
  }
  if(!["CONTADO","CREDITO"].includes(venta.estado)){
    return {
      otrosPedidos,seleccionable:false,
      situacion:"POR REVISAR",lineas:[]
    };
  }
  const solicitado=new Map(),entregado=new Map();
  const usado=new Map(),consumido=new Map();

  // CANTIDADES SOLICITADAS Y ENTREGADAS
  for(const a of pedido.articulos){
    const k=id(a.productoId);
    sumar(solicitado,k,a.cantidad);
    sumar(entregado,k,a.cantidadEntregada||0);
  }

  // CANTIDADES YA VINCULADAS
  for(const v of otros)for(const l of v.lineas||[]){
    sumar(usado,id(l.vendidoId),l.cantidad);
  }
  for(const v of anteriores)for(const a of v.aplicaciones||[]){
    sumar(consumido,id(a.productoId),a.cantidad);
  }
  try{
    const {lineas}=distribuirFacturaPedido(
      venta.detalle,solicitado,entregado,anteriores,otros
    );

    // EVITAR DESCUENTOS INCORRECTOS DE INVENTARIO
    for(const l of lineas){
      if(!l.descontado)continue;
      const k=id(l.productoId);
      sumar(consumido,k,l.cantidad);
      if(venta.estado!=="CONTADO"||consumido.get(k)>(entregado.get(k)||0)){
        return {
          otrosPedidos,seleccionable:false,
          situacion:"REVISAR INVENTARIO",lineas:[]
        };
      }
    }

    // PRODUCTOS DISPONIBLES PARA VINCULAR
    return {
      otrosPedidos,seleccionable:true,
      situacion:"DISPONIBLE",
      lineas:lineas.map(l=>{
        const original=venta.detalle.find(x=>id(x._id)===id(l.vendidoId));
        const articulo=pedido.articulos.find(x=>id(x.productoId)===id(l.productoId));
        return {
          vendidoId:l.vendidoId,
          productoId:l.productoId,
          codigo:articulo?.codigo,
          descripcion:articulo?.descripcion||"",
          cantidadFacturada:original.cantidad,
          cantidadDisponible:redondear(
            original.cantidad-(usado.get(id(l.vendidoId))||0)
          ),
          cantidad:l.cantidad
        };
      })
    };
  }catch(error){
    if(error.estado!==409)throw error;
    return {
      otrosPedidos,seleccionable:false,
      situacion:"NO DISPONIBLE",
      motivo:error.message,lineas:[]
    };
  }
}

// =========================================================
// CONSULTAR FACTURAS POR CLIENTE O DESDE UN PEDIDO
// =========================================================
export async function consultarFacturasCliente(req,res){
  try{
    const sede=validarSede(req.query.sede||"TIENDITA");
    comprobarAcceso(req,sede);
    const inicio=fecha(req.query.desde);
    const fin=fecha(req.query.hasta);
    if(inicio>fin)throw fallo(400,"Rango de fechas inválido.");
    fin.setUTCDate(fin.getUTCDate()+1);
    const page=entero(req.query.page,1,10000);
    const limit=entero(req.query.limit,20,50);
    const estado=req.query.estado||"TODOS";
    if(!["TODOS","CONTADO","CREDITO"].includes(estado)){
      throw fallo(400,"Estado inválido.");
    }

    // =====================================================
    // IDENTIFICAR CLIENTES
    // =====================================================
    let pedido=null,clientes=[];
    if(req.query.pedidoId!==undefined){
      if(typeof req.query.pedidoId!=="string"||
        !mongoose.isValidObjectId(req.query.pedidoId)){
        throw fallo(400,"Pedido inválido.");
      }
      pedido=await Pedido.findById(req.query.pedidoId).lean();
      if(!pedido||pedido.estado==="CANCELADO"){
        throw fallo(404,"Pedido no disponible.");
      }
      if((entregaDirectaRubio(pedido)?"MONASTERIO":"TIENDITA")!==sede){
        throw fallo(403,"El pedido pertenece a otra sede de entrega.");
      }
      clientes=[await clientePedido(pedido)];
    }else{
      if(typeof req.query.q!=="string"){
        throw fallo(400,"Ingrese la cédula, RIF o nombre.");
      }
      const q=req.query.q.trim();
      if(q.length<2||q.length>100){
        throw fallo(400,"Ingrese entre 2 y 100 caracteres para buscar.");
      }
      const rx=new RegExp(escapar(q),"i");
      clientes=await Cliente.find({
        $or:[
          {identificacion:rx},
          {nombreCompleto:rx}
        ]
      }).select("identificacion nombreCompleto").limit(101).lean();
      if(clientes.length>100){
        throw fallo(400,"La búsqueda es muy amplia. Escriba más datos del cliente.");
      }
    }
    const nombres=new Map(
      clientes.filter(c=>c.identificacion)
        .map(c=>[id(c.identificacion),c.nombreCompleto])
    );
    if(!nombres.size){
      return res.json({ok:true,lista:[],page,limit,total:0});
    }

    // =====================================================
    // CONSULTAR VENTAS DE LA SEDE Y PERÍODO
    // =====================================================
    const filtro={
      ...sedeCredito(sede),
      tipoMovimiento:{$ne:"OTRO_INGRESO"},
      factura:{$gt:0},
      cliente:{$in:[...nombres.keys()]},
      fecha:{$gte:inicio,$lt:fin},
      ...(estado!=="TODOS"?{estado}:{})
    };
    const etapas=[{$match:filtro}];
    const consultarDetalle=(extras={},limitUno=false)=>({
      $lookup:{
        from:Vendidos.collection.name,
        let:{numero:"$factura"},
        pipeline:[
          {$match:{
            ...sedeCredito(sede),
            ...extras,
            $expr:{$eq:["$factura","$$numero"]}
          }},
          {$project:{
            productoId:1,
            cantidad:1,
            descuentaInventario:1
          }},
          ...(limitUno?[{$limit:1}]:[])
        ],
        as:limitUno?"coincidencia":"detalle"
      }
    });

    // =====================================================
    // FILTRAR FACTURAS CON PRODUCTOS DEL PEDIDO
    // =====================================================
    if(pedido){
      etapas.push(
        consultarDetalle({
          productoId:{$in:pedido.articulos.map(a=>a.productoId)}
        },true),
        {$match:{"coincidencia.0":{$exists:true}}}
      );
    }
    etapas.push(
      {$sort:{fecha:-1,factura:-1,_id:-1}},
      {$facet:{
        total:[{$count:"n"}],
        filas:[
          {$skip:(page-1)*limit},
          {$limit:limit},
          consultarDetalle(),
          {$project:{
            factura:1,fecha:1,cliente:1,total:1,
            estado:1,detalle:1
          }}
        ]
      }}
    );
    const [resultado]=await Ventas.aggregate(etapas);
    const filas=resultado?.filas||[];

    // =====================================================
    // CONSULTAR VINCULACIONES EXISTENTES
    // =====================================================
    let vinculos=[],anteriores=[];
    if(pedido&&filas.length){
      const ids=filas.map(v=>v._id);
      vinculos=await mongoose.connection.db
        .collection("vinculosPedidosVentas")
        .find({
          $or:[
            {pedidoId:pedido._id},
            {ventaId:{$in:ids}},
            {_id:{$in:ids}}
          ]
        }).toArray();
      anteriores=vinculos.filter(v=>id(v.pedidoId)===id(pedido._id));
    }

    // =====================================================
    // PREPARAR RESULTADOS
    // =====================================================
    const lista=filas.map(v=>{
      const datos={
        ventaId:v._id,
        factura:v.factura,
        fecha:v.fecha,
        cliente:v.cliente,
        clienteNombre:nombres.get(id(v.cliente))||"SIN NOMBRE",
        total:v.total,
        estado:v.estado,
        productos:v.detalle.length
      };
      return pedido
        ?{...datos,...candidata(pedido,v,anteriores,vinculos)}
        :datos;
    });
    return res.json({
      ok:true,
      lista,page,limit,
      total:resultado?.total?.[0]?.n||0
    });
  }catch(error){
    console.error("Error consultando facturas del cliente:",error);
    return res.status(error.estado||500).json({
      ok:false,
      mensaje:error.estado
        ?error.message
        :"No se pudieron consultar las facturas del cliente."
    });
  }
}