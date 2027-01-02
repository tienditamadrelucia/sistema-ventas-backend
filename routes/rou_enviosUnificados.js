import express from "express";
import mongoose from "mongoose";
import {createHash} from "node:crypto";
import EnvioUnificado from "../models/EnvioUnificado.js";
import Pedido from "../models/Pedido.js";
import EnvioPedido from "../models/EnvioPedido.js";
import EnvioLote from "../models/EnvioLote.js";
import LoteCrianza from "../models/LoteCrianza.js";
import ProduccionPollo from "../models/ProduccionPollo.js";
import Producto from "../models/Producto.js";
import Categoria from "../models/Categoria.js";
import Actividad from "../models/dbListaProductiva.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import {MovimientoHuevos,GrupoGallinas} from "../models/Huevos.js";
import {autenticar,comprobarAcceso,comprobarAbierta,comprobarPeriodoTrasladado,fallo} from "../utils/controlCaja.js";
import {tocarDias} from "../utils/transaccionCaja.js";
import {configuracionHuevos,bloquearRegistroHuevos} from "../utils/inventarioHuevos.js";
import {responsablePedido,entregaDirectaRubio} from "../utils/controlPedidos.js";
import {recibirFotografiasPedido,guardarFotografiasPedido,eliminarFotografiasPedido} from "../utils/fotografiasPedidos.js";
import {despacharPedidoTiendita,recibirDespachoTiendita} from "../controllers/pedidos.js";
import {registrarEnvioLote} from "../controllers/enviarLote.js";
import {registrarRecepcionEnvioLote} from "../controllers/recibirEnvioLote.js";
import {guardarMovimiento,recibirHuevos} from "../controllers/huevos.js";
import {saldoInventario,comprobarDescuentoRetroactivo} from "../utils/saldoInventario.js";
import {siguienteReferenciaDocumento} from "../utils/operacionDocumentoInventario.js";
import {ENVIO_UNIFICADO} from "../utils/envioUnificadoInterno.js";

const router=express.Router();
const M="MONASTERIO",T="TIENDITA";
const fechaHoy=()=>new Intl.DateTimeFormat("sv-SE",{timeZone:"America/Caracas",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const fechaDia=d=>new Date(d+"T00:00:00.000Z");
const hash=s=>createHash("sha256").update(s).digest("hex");
const norma=s=>String(s||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toUpperCase().replace(/\s+/g," ").trim();
const esId=x=>typeof x==="string"&&/^[a-f\d]{24}$/i.test(x);
const id=x=>{if(!esId(x))throw fallo(400,"Identificador inválido.");return x.toLowerCase();};
const clave=x=>{if(typeof x!=="string"||!/^([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i.test(x))throw fallo(400,"Identificador de solicitud inválido.");return x.toLowerCase();};
const txt=(x,max=2000)=>{if(x==null)return "";if(typeof x!=="string"||x.length>max)throw fallo(400,"Revise el texto de observaciones.");return x.trim();};
const cantidad=(x,cero=false,dec=6)=>{
  const n=Number(x),factor=10**dec;
  if(typeof x!=="number"||!Number.isFinite(n)||n<0||(!cero&&n===0)||n>1000000||Math.round(n*factor)/factor!==n)throw fallo(400,"Revise las cantidades ingresadas.");
  return n;
};
const entero=(x,cero=false)=>cantidad(x,cero,0);
const lista=(x,max=100)=>{if(!Array.isArray(x)||x.length>max)throw fallo(400,"Revise la lista de artículos.");return x;};
const unicos=(arr,fn)=>{if(new Set(arr.map(fn)).size!==arr.length)throw fallo(400,"No repita artículos o envíos.");return arr;};
const filtroSede=s=>s===M?{sede:M}:{$or:[{sede:T},{sede:{$exists:false}}]};
const rev=x=>{if(!Number.isSafeInteger(x)||x<0)throw fallo(400,"Actualice la consulta antes de continuar.");return x;};
const persona=req=>req.usuarioCaja.nombre||req.usuarioCaja.usuario;
const publico=x=>{const o=x.toObject?x.toObject():{...x};delete o.huella;delete o.huellaRecepcion;delete o.claveRecepcion;return o;};
const err=(res,e)=>{
  const estado=e.estado||(e.name==="ValidationError"?400:e.name==="VersionError"||e.code===11000?409:500);
  if(estado>=500)console.error("Envío unificado:",e);
  return res.status(estado).json({ok:false,mensaje:estado>=500?"No se pudo confirmar. Consulte el historial antes de reenviar.":e.message,
    ...(e.codigo==="POSIBLE_DUPLICIDAD_PEDIDO"?{codigo:e.codigo,coincidencias:e.coincidencias,revisionDuplicidad:e.revisionDuplicidad,envioPedidoId:e.envioPedidoId,esAdministrador:res.req?.usuarioCaja?.rol==="ADMINISTRADOR"}:{})});
};
async function transaccion(fn){
  await EnvioUnificado.init();
  const session=await mongoose.startSession();
  try{
    let d;
    await session.withTransaction(async()=>{d=await fn(session);},{readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
    return d;
  }finally{await session.endSession();}
}
async function protegerDia(d,s,session){
  await tocarDias([{fecha:d,sede:s}],session);
  await comprobarPeriodoTrasladado(d,s,session);
  await comprobarAbierta(d,s,session);
}
// Invocar los mismos controladores sin una segunda respuesta ni una segunda transacción.
async function interno(fn,req,params,body,session,envioId,fotografias){
  const sub={usuarioCaja:req.usuarioCaja,session:req.session,params,body,method:"POST",query:{},files:[],
    [ENVIO_UNIFICADO]:{session,id:envioId,fotografias}};
  let resultado,status=200;
  const res={status(n){status=n;return this;},json(d){resultado=d;return this;}};
  await fn(sub,res);
  if(status>=400||resultado?.ok!==true)throw fallo(status>=400?status:500,resultado?.mensaje||"No se pudo registrar el movimiento.");
  return resultado;
}
async function controlados(session){
  const cfg=await configuracionHuevos(session);
  const ids=new Set([cfg?.productoMonasterioId,cfg?.productoTienditaId].filter(Boolean).map(String));
  const entradas=await Entrada.distinct("productoId",{$or:[{loteId:{$ne:null}},{produccionId:{$ne:null}},{envioId:{$ne:null}}]}).session(session);
  const producidos=await ProduccionPollo.distinct("detalles.productoId").session(session);
  for(const x of [...entradas,...producidos])ids.add(String(x));
  const especiales=await Producto.find({_id:{$in:[...ids]}}).select("descripcion").session(session).lean();
  return {ids,nombres:new Set(especiales.map(p=>norma(p.descripcion))),cfg};
}
function especial(p,c){return c.ids.has(String(p._id))||c.nombres.has(norma(p.descripcion));}
const camposProducto="codigo descripcion medida categoria venta origen actividadProductiva stock costo sede";
const ficha=p=>({productoId:p._id,codigo:p.codigo,descripcion:p.descripcion,medida:p.medida,categoria:p.categoria||"",precioVenta:Number(p.venta||0),precioCompra:Number(p.costo||0)});
async function productoValido(x,s,control,session){
  const p=await Producto.findOne({_id:id(x),...filtroSede(s)}).session(session).lean();
  if(!p||especial(p,control))throw fallo(409,"Seleccione un artículo ordinario; huevos y pollo deben enviarse con su seguimiento.");
  return p;
}
async function documento(tipo,envioId,numero,dia,sede,detalles,req,session){
  if(!detalles.length)return null;
  const referencia=await siguienteReferenciaDocumento(tipo,session);
  const doc=new DocumentoInventario({tipo,referencia,fecha:fechaDia(dia),sede,
    motivo:tipo==="ENTRADA"?"ENVÍO DEL MONASTERIO":"ENVÍO A TIENDITA",
    observaciones:"Salida unificada "+numero,envioUnificadoId:envioId,detalles,
    registradoPor:req.usuarioCaja._id,claveOperacion:"UNIFICADO-"+tipo+"-"+envioId,
    firmaOperacion:"UNIFICADO-"+tipo+"-"+envioId,estado:"PENDIENTE"});
  await doc.save({session});
  await mongoose.connection.db.collection("auditoriaDocumentosInventario").insertOne({documentoId:doc._id,referencia,accion:"CREAR",usuarioId:req.usuarioCaja._id,fecha:new Date(),antes:null,despues:doc.toObject()},{session});
  return doc;
}
router.use(autenticar);

// CATÁLOGO Y PEDIDOS ABIERTOS DEL MONASTERIO, INCLUSO SI NO TIENE ACCESO A LA CAJA.
router.get("/opciones",async(req,res)=>{
  try{
    comprobarAcceso(req,M);
    const control=await controlados(null);
    const pedidos=await Pedido.find({estado:{$nin:["CANCELADO","ENTREGADO","SIN_ENVIAR"]},lugarEntrega:{$ne:"RUBIO"},
      $or:[{sedeOrigen:M},{fechaRecepcionMonasterio:{$ne:null}}]}).select("numero cliente articulos __v sedeOrigen revision revisionConfirmadaMonasterio modificacionPendiente fechaEntrega").sort({fechaEntrega:1}).lean();
    const articulos=p=>p.articulos.filter(a=>a.cantidad-a.cantidadEnviada>0.000001).map(a=>({_id:a._id,productoId:a.productoId,codigo:a.codigo,descripcion:a.descripcion,medida:a.medida,pendiente:Math.round((a.cantidad-a.cantidadEnviada)*1e6)/1e6,especial:control.ids.has(String(a.productoId))}));
    const listaPedidos=pedidos.filter(p=>!p.modificacionPendiente&&p.revision===p.revisionConfirmadaMonasterio).map(p=>({...p,articulos:articulos(p)})).filter(p=>p.articulos.length);
    const catalogo=await Producto.find({}).select(camposProducto).sort({descripcion:1}).lean();
    // Filtrar por sede y excluyendo los productos sometidos a seguimiento.
    const destino=catalogo.filter(p=>(p.sede||T)===T&&!especial(p,control));
    const origen=catalogo.filter(p=>p.sede===M&&!especial(p,control));
    const [lotes,categorias,actividades]=await Promise.all([
      LoteCrianza.find({sede:M,especie:"POLLOS"}).select("nombre fechaInicio").sort({fechaInicio:-1}).lean(),
      Categoria.find({}).sort({descripcion:1}).lean(),Actividad.find({activa:true}).sort({descripcion:1}).lean()
    ]);
    return res.json({ok:true,pedidos:listaPedidos,productos:destino,origenes:origen,lotes,categorias,actividades});
  }catch(e){return err(res,e);}
});

// CATÁLOGO REAL DE RECEPCIÓN Y ÚLTIMAS EQUIVALENCIAS CONFIRMADAS.
router.get("/catalogo-recepcion",async(req,res)=>{
  try{
    comprobarAcceso(req,T);
    const control=await controlados(null);
    const catalogo=await Producto.find(filtroSede(T)).select(camposProducto).sort({descripcion:1}).lean();
    const productos=catalogo.filter(p=>!especial(p,control));
    const [categorias,actividades]=await Promise.all([
      Categoria.find({}).sort({descripcion:1}).lean(),Actividad.find({activa:true}).sort({descripcion:1}).lean()
    ]);
    const sugerencias={};
    if(req.query.envioId){
      const e=await EnvioUnificado.findById(id(req.query.envioId)).select("otros").lean();
      if(!e)throw fallo(404,"Envío no encontrado.");
      const ids=e.otros.filter(a=>a.catalogoOrigen===true).map(a=>a.productoId);
      if(ids.length){
        const anteriores=await EnvioUnificado.aggregate([
          {$match:{estado:"RECIBIDO", "otros.productoId":{$in:ids}}},
          {$unwind:"$otros"},
          {$match:{"otros.catalogoOrigen":true,"otros.productoId":{$in:ids},"otros.destinos.0":{$exists:true}}},
          {$sort:{fechaRecepcion:-1,_id:-1}},
          {$group:{_id:"$otros.productoId",destinos:{$first:"$otros.destinos"}}}
        ]);
        const vigentes=new Set(productos.map(p=>String(p._id)));
        for(const a of anteriores)sugerencias[String(a._id)]=a.destinos.map(d=>String(d.productoId)).filter(x=>vigentes.has(x));
      }
    }
    return res.json({ok:true,productos,pollos:catalogo.filter(p=>p.origen==="PRODUCCION_MONASTERIO"),categorias,actividades,sugerencias});
  }catch(e){return err(res,e);}
});

// ALTA DE PRODUCTO ORDINARIO DE PRODUCCIÓN, SIN INVENTAR EXISTENCIAS.
router.post("/productos",async(req,res)=>{
  try{
    const b=req.body||{},sede=b.sede;
    if(![M,T].includes(sede))throw fallo(409,"Actualice la aplicación para crear el producto en la sede correcta.");
    comprobarAcceso(req,sede);
    const descripcion=txt(b.descripcion,160).toUpperCase().replace(/\s+/g," "),categoria=txt(b.categoria,30),medida=norma(txt(b.medida,30));
    const venta=cantidad(b.venta,sede===M),actividadProductiva=id(b.actividadProductiva);
    if(!descripcion||!categoria||!["UNIDAD","KILO","LITRO","METRO","GRAMO","PAQUETE","PAR","CAJA","DOCENA"].includes(medida))throw fallo(400,"Complete descripción, categoría, unidad y precio.");
    if(b.generaParticipacion!==true&&b.generaParticipacion!==false)throw fallo(400,"Indique si genera participación.");
    const genera=b.generaParticipacion;
    const tipo=genera?b.tipoParticipacion:"NINGUNA",valor=genera?cantidad(b.valorParticipacion):0;
    if(genera&&(!["PORCENTAJE","MONTO_FIJO"].includes(tipo)||(tipo==="PORCENTAJE"&&valor>100)))throw fallo(400,"Revise la participación.");
    const producto=await transaccion(async session=>{
      const control=await controlados(session);
      if(control.nombres.has(norma(descripcion)))throw fallo(409,"Ese producto tiene control especial. Utilice su módulo.");
      if(!await Categoria.exists({codigo:categoria}).session(session)||!await Actividad.exists({_id:actividadProductiva,activa:true}).session(session))throw fallo(400,"Seleccione una categoría y actividad vigentes.");
      // La escritura de un contador coordina las altas simultáneas de este módulo.
      await mongoose.connection.db.collection("contadoresDocumentosInventario").updateOne({_id:"PRODUCTOS_UNIFICADO_"+sede},{$inc:{numero:1}},{upsert:true,session});
      const existentes=await Producto.find(filtroSede(sede)).select("codigo descripcion").sort({codigo:-1}).session(session).lean();
      if(existentes.some(p=>norma(p.descripcion)===norma(descripcion)))throw fallo(409,"El producto ya existe. Búsquelo en el catálogo.");
      const codigo=Number(existentes[0]?.codigo||0)+1;
      if(!Number.isSafeInteger(codigo)||codigo<=0)throw fallo(409,"No se pudo asignar el código.");
      const p=new Producto({codigo,sede,descripcion,categoria,medida,venta,stock:0,costo:0,fechaIngreso:fechaDia(fechaHoy()),origen:"PRODUCCION_MONASTERIO",
        actividadProductiva,generaParticipacion:genera,beneficiarioParticipacion:genera?M:"NINGUNO",tipoParticipacion:tipo,valorParticipacion:valor,disponibleParaPedidos:false});
      await p.save({session});return p;
    });
    return res.status(201).json({ok:true,producto});
  }catch(e){return err(res,e);}
});

// LISTADO Y DETALLE. Las cuentas sólo ven el historial de su sede autorizada.
router.get("/",async(req,res)=>{
  try{
    comprobarAcceso(req,req.query.sede);
    const estado=req.query.estado||"TODOS";
    if(!["TODOS","EN_TRANSITO","RECIBIDO","RECIBIDO_CON_DIFERENCIAS"].includes(estado))throw fallo(400,"Estado inválido.");
    const pagina=Number(req.query.pagina||1);if(!Number.isSafeInteger(pagina)||pagina<1||pagina>10000)throw fallo(400,"Página inválida.");
    const f=estado==="TODOS"?{}:{estado};
    const envios=await EnvioUnificado.find(f).sort({fecha:-1,_id:-1}).skip((pagina-1)*30).limit(30).lean();
    const total=await EnvioUnificado.countDocuments(f);
    return res.json({ok:true,envios:envios.map(publico),pagina,paginas:Math.max(1,Math.ceil(total/30)),total});
  }catch(e){return err(res,e);}
});
router.get("/:id",async(req,res)=>{
  try{
    comprobarAcceso(req,req.query.sede);
    const e=await EnvioUnificado.findById(id(req.params.id)).lean();
    if(!e)throw fallo(404,"Envío no encontrado.");
    return res.json({ok:true,envio:publico(e)});
  }catch(e){return err(res,e);}
});

function normalizarSalida(b){
  const pedidos=unicos(lista(b.pedidos,15).map(p=>({id:id(p.id),version:rev(p.version),articulos:unicos(lista(p.articulos).map(a=>({articuloId:id(a.articuloId),cantidad:cantidad(a.cantidad),observaciones:txt(a.observaciones,1000)})),a=>a.articuloId)})),p=>p.id);
  const huevos=unicos(lista(b.huevos,30).map(h=>({grupoId:id(h.grupoId),unidades:entero(h.unidades)})),h=>h.grupoId);
  const pollos=unicos(lista(b.pollos,15).map(l=>({loteId:id(l.loteId),detalles:unicos(lista(l.detalles,7).map(a=>({productoId:id(a.productoId),pesoKg:cantidad(a.pesoKg,false,3),cantidadPresentaciones:a.cantidadPresentaciones==null?null:entero(a.cantidadPresentaciones)})),a=>a.productoId)})),l=>l.loteId);
  const otros=unicos(lista(b.otros,100).map(a=>{
    if(a.catalogoOrigen===true){
      if(!["EXISTENCIAS","PRODUCCION_DIRECTA"].includes(a.modoOrigen)||a.origenId)throw fallo(400,"Seleccione el origen del artículo del Monasterio.");
      return {productoId:id(a.productoId),cantidad:cantidad(a.cantidad),catalogoOrigen:true,modoOrigen:a.modoOrigen};
    }
    return {productoId:id(a.productoId),cantidad:cantidad(a.cantidad),origenId:a.origenId?id(a.origenId):null};
  }),a=>a.productoId);
  if(huevos.some(h=>h.unidades%15!==0))throw fallo(400,"Los huevos deben enviarse en múltiplos de 15.");
  if(!pedidos.length&&!huevos.length&&!pollos.length&&!otros.length)throw fallo(400,"Agregue artículos al envío.");
  if(pedidos.some(p=>!p.articulos.length)||pollos.some(l=>!l.detalles.length))throw fallo(400,"Complete los artículos de cada pedido o lote.");
  unicos(otros.filter(a=>a.origenId||a.catalogoOrigen),a=>a.origenId||a.productoId);
  return {pedidos,huevos,pollos,otros,observaciones:txt(b.observaciones)};
}

// DESPACHAR TODO JUNTO. Cada submovimiento utiliza la misma sesión de MongoDB.
router.post("/",(req,res,next)=>{try{comprobarAcceso(req,M);next();}catch(e){return err(res,e);}},recibirFotografiasPedido,async(req,res)=>{
  const fotosPorPedido=new Map();let confirmado=false,incierto=false,usadas=false,envioId;
  try{
    comprobarAcceso(req,M);
    let b=req.body||{};
    if(typeof b.datos==="string"){try{b=JSON.parse(b.datos);}catch{throw fallo(400,"Solicitud inválida.");}}
    const solicitud=clave(b.solicitudId),datos=normalizarSalida(b);
    if(datos.pedidos.length&&!req.files?.length)throw fallo(400,"Adjunte al menos una fotografía donde se vean los pedidos despachados.");
    const huella=hash(JSON.stringify(datos));
    envioId=new mongoose.Types.ObjectId(hash("envio-unificado:"+req.usuarioCaja._id+":"+solicitud).slice(0,24));
    const anterior=await EnvioUnificado.findById(envioId).select("+huella").lean();
    if(anterior){if(anterior.huella!==huella)throw fallo(409,"La solicitud ya fue utilizada con otros datos.");return res.json({ok:true,repetida:true,envio:publico(anterior)});}
    if(datos.otros.some(a=>a.catalogoOrigen!==true))throw fallo(409,"Actualice la aplicación antes de enviar artículos: ahora se utiliza el catálogo del Monasterio.");
    // Fotos separadas por pedido, fuera de la transacción para no duplicarlas en los reintentos.
    const responsable=responsablePedido(req,M);
    for(const p of datos.pedidos)fotosPorPedido.set(p.id,await guardarFotografiasPedido(req.files,"DESPACHO",responsable));
    const dia=fechaHoy(),numero="SAL-T-"+String(envioId).slice(-12).toUpperCase();
    const envio=await transaccion(async session=>{
      usadas=false;
      const previo=await EnvioUnificado.findById(envioId).select("+huella").session(session);
      if(previo){if(previo.huella!==huella)throw fallo(409,"La solicitud ya fue utilizada.");return previo;}
      await protegerDia(dia,M,session);
      const control=await controlados(session),pedidos=[],huevos=[],pollos=[],otros=[],salidas=[];
      for(const p of datos.pedidos){
        const r=await interno(despacharPedidoTiendita,req,{id:p.id},{version:p.version,articulos:p.articulos,observaciones:datos.observaciones},session,envioId,fotosPorPedido.get(p.id));
        const e=r.envio;pedidos.push({id:e._id,pedidoId:p.id,numeroPedido:e.numeroPedido,cliente:r.pedido.cliente,sedeOrigen:r.pedido.sedeOrigen,numeroEnvio:e.numeroEnvio,version:e.__v,articulos:e.articulos.map(a=>({articuloPedidoId:a.articuloPedidoId,productoId:a.productoId,codigo:a.codigo,descripcion:a.descripcion,medida:a.medida,cantidad:a.cantidadEnviada,especial:control.ids.has(String(a.productoId))}))});
      }
      if(datos.huevos.length&&!await bloquearRegistroHuevos(session))throw fallo(409,"Configure primero el módulo de huevos.");
      for(const h of datos.huevos){
        const r=await guardarMovimiento({usuarioCaja:req.usuarioCaja,params:{},body:{tipo:"ENVIO",sede:M,grupoId:h.grupoId,fecha:dia,unidades:h.unidades,observaciones:datos.observaciones},[ENVIO_UNIFICADO]:{session,id:envioId}},session);
        const mov=await MovimientoHuevos.findById(r.id).session(session).lean(),grupo=await GrupoGallinas.findById(h.grupoId).session(session).lean();
        huevos.push({id:mov._id,grupoId:h.grupoId,nombre:grupo?.nombre||"Grupo de gallinas",unidades:mov.unidades,version:mov.__v});
      }
      for(const l of datos.pollos){
        const r=await interno(registrarEnvioLote,req,{id:l.loteId},{fecha:dia,observaciones:datos.observaciones,claveOperacion:solicitud,detalles:l.detalles},session,envioId);
        const e=r.envio.toObject?r.envio.toObject():r.envio,lote=await LoteCrianza.findById(l.loteId).session(session).lean();
        pollos.push({id:e._id,loteId:l.loteId,nombre:lote?.nombre||e.numeroEnvio,numeroEnvio:e.numeroEnvio,version:e.__v,detalles:e.detalles.map(a=>({productoOrigenId:a.productoOrigenId,codigoOrigen:a.codigoOrigen,descripcionOrigen:a.descripcionOrigen,presentacion:a.presentacion,pesoEnviadoKg:a.pesoEnviadoKg,presentacionesEnviadas:a.presentacionesEnviadas}))});
      }
      for(const a of datos.otros){
          const p=await productoValido(a.productoId,M,control,session);
          if(norma(p.medida)==="UNIDAD"&&!Number.isInteger(a.cantidad))throw fallo(400,"Indique unidades enteras de "+p.descripcion+".");
          if(!p.medida)throw fallo(409,"El producto "+p.descripcion+" no tiene unidad de medida.");
          await Producto.updateOne({_id:p._id},{$inc:{__v:1}},{session});
          let salidaId=null;
          if(a.modoOrigen==="EXISTENCIAS"){
            await comprobarDescuentoRetroactivo(p,M,fechaDia(dia),a.cantidad,session);
            const s=new Salida({fecha:fechaDia(dia),sede:M,productoId:p._id,codigo:p.codigo,categoria:p.categoria||"",cantidad:a.cantidad,observacion:"ENVÍO A TIENDITA",envioUnificadoId:envioId});
            await s.save({session});salidaId=s._id;
            salidas.push({productoId:p._id,codigo:p.codigo,descripcion:p.descripcion,categoria:p.categoria||"",unidad:p.medida,cantidad:a.cantidad,salidaId});
          }else{
            if(p.origen!=="PRODUCCION_MONASTERIO")throw fallo(409,"Sólo la producción propia puede enviarse directamente.");
            const saldo=await saldoInventario(p,M,session);
            if(!Number.isFinite(saldo.stockReal)||Math.abs(saldo.stockReal)>0.000001)throw fallo(409,"El saldo de "+p.descripcion+" no está en cero. Traslade existencias o revise el inventario antes de enviar producción directa.");
          }
          otros.push({...ficha(p),catalogoOrigen:true,modoOrigen:a.modoOrigen,origenTipo:p.origen||"COMPRADO",precioCompra:salidaId?Number(p.costo||0):0,cantidad:a.cantidad,salidaId});
      }
      const doc=await documento("SALIDA",envioId,numero,dia,M,salidas,req,session);
      const e=new EnvioUnificado({_id:envioId,numero,fecha:fechaDia(dia),enviadoPor:req.usuarioCaja._id,nombreEnvio:persona(req),huella,observaciones:datos.observaciones,pedidos,huevos,pollos,otros,documentoSalidaId:doc?._id||null,referenciaSalida:doc?.referencia||""});
      await e.save({session});usadas=true;return e;
    });
    confirmado=true;
    return res.status(201).json({ok:true,envio:publico(envio)});
  }catch(e){
    incierto=e.hasErrorLabel?.("UnknownTransactionCommitResult")===true;
    return err(res,e);
  }finally{
    if((!confirmado&&!incierto)||(confirmado&&!usadas)){
      for(const fotos of fotosPorPedido.values())await eliminarFotografiasPedido(fotos).catch(()=>{});
    }
  }
});

// Verificar exactamente todos los grupos y artículos enviados.
function mapaExacto(arr,esperados,clave="id"){
  const m=new Map(unicos(lista(arr,200),x=>id(x[clave])).map(x=>[id(x[clave]),x]));
  if(m.size!==esperados.length||esperados.some(x=>!m.has(String(x[clave]))))throw fallo(400,"Debe revisar todos los artículos y envíos; actualice la consulta.");
  return m;
}
function revisado(v){if(v!==true)throw fallo(400,"Marque todos los artículos como revisados.");}
// Cantidad de origen y cantidad de destino son magnitudes distintas.
function normalizarDestinos(a,d){
  const q=cantidad(d.cantidadRecibida,true),motivo=txt(d.observaciones);
  if(q>a.cantidad||(q!==a.cantidad&&!motivo))throw fallo(400,"Revise cantidad o explique la diferencia de "+a.descripcion+".");
  if(norma(a.medida)==="UNIDAD"&&!Number.isInteger(q))throw fallo(400,"Indique unidades enteras de "+a.descripcion+".");
  // La recepción antigua sólo es válida para los envíos anteriores.
  if(d.destinos===undefined&&a.catalogoOrigen!==true)return {q,motivo,conversion:"",destinos:q?[{productoId:String(a.productoId),cantidad:q,cantidadOrigen:q}]:[]};
  const destinos=unicos(lista(d.destinos,20).map(x=>({productoId:id(x.productoId),cantidad:cantidad(x.cantidad),cantidadOrigen:cantidad(x.cantidadOrigen)})),x=>x.productoId);
  if(destinos.reduce((n,x)=>n+Math.round(x.cantidadOrigen*1e6),0)!==Math.round(q*1e6))throw fallo(400,"Distribuya toda la cantidad recibida de "+a.descripcion+" entre los productos de Tiendita.");
  return {q,motivo,conversion:txt(d.conversion),destinos};
}
function verificarMagnitud(origen,destino,qOrigen,qDestino){
  // Las magnitudes físicas conocidas no admiten equivalencias contradictorias.
  const factores={KILO:["MASA",1000],GRAMO:["MASA",1],LITRO:["VOLUMEN",1],METRO:["LONGITUD",1]};
  const o=factores[norma(origen)],d=factores[norma(destino)];
  return !o||!d||o[0]!==d[0]||Math.abs(qOrigen*o[1]-qDestino*d[1])<=0.000001;
}
function verificarDestino(a,x,p,conversion){
  if(!p.medida)throw fallo(400,"El producto "+p.descripcion+" no tiene unidad de medida.");
  if(norma(p.medida)==="UNIDAD"&&!Number.isInteger(x.cantidad))throw fallo(400,"Indique unidades enteras de "+p.descripcion+".");
  if(a.origenTipo&&(p.origen||"COMPRADO")!==a.origenTipo)throw fallo(409,"Revise el origen (comprado o producción propia) de "+p.descripcion+" en Tiendita.");
  if(!verificarMagnitud(a.medida,p.medida,x.cantidadOrigen,x.cantidad))throw fallo(400,"La cantidad física no corresponde a la equivalencia entre "+a.medida+" y "+p.medida+" de "+p.descripcion+".");
  if((norma(a.medida)!==norma(p.medida)||x.cantidad!==x.cantidadOrigen)&&!conversion)throw fallo(400,"Explique la conversión de "+a.descripcion+" a "+p.descripcion+".");
}
router.post("/:id/recepcion",async(req,res)=>{
  try{
    comprobarAcceso(req,T);
    const envioId=id(req.params.id),b=req.body||{},solicitud=clave(b.solicitudId),version=rev(b.version),huella=hash(JSON.stringify(b));
    const e=await transaccion(async session=>{
      const envio=await EnvioUnificado.findById(envioId).select("+claveRecepcion +huellaRecepcion").session(session);
      if(!envio)throw fallo(404,"Envío no encontrado.");
      if(envio.estado!=="EN_TRANSITO"){
        if(envio.claveRecepcion===solicitud&&envio.huellaRecepcion===huella&&String(envio.recibidoPor)===String(req.usuarioCaja._id))return envio;
        throw fallo(409,"El envío ya fue recibido. Actualice el historial; no vuelva a ingresarlo.");
      }
      if(envio.__v!==version)throw fallo(409,"El envío cambió. Actualice la consulta.");
      const dia=fechaHoy();if(fechaDia(dia)<envio.fecha)throw fallo(400,"Fecha de recepción anterior al envío.");
      await protegerDia(dia,T,session);
      const observaciones=txt(b.observaciones),mp=mapaExacto(b.pedidos,envio.pedidos),mh=mapaExacto(b.huevos,envio.huevos),ml=mapaExacto(b.pollos,envio.pollos),mo=mapaExacto(b.otros,envio.otros,"productoId");
      let diferencias=false;
      const pedidos=[],huevos=[],pollos=[],otros=[],entradas=[];
      if(envio.huevos.length&&!await bloquearRegistroHuevos(session))throw fallo(409,"Configure el módulo de huevos.");
      for(const h of envio.huevos){
        const d=mh.get(String(h.id));revisado(d.revisado);
        const recibidos=entero(d.recibidos,true),partidos=entero(d.partidos,true),faltantes=entero(d.faltantes,true),motivo=txt(d.motivo);
        await recibirHuevos({usuarioCaja:req.usuarioCaja,method:"POST",params:{id:String(h.id)},body:{fecha:dia,versionEsperada:h.version,revisado:true,recibidos,partidos,faltantes,motivo,observaciones},[ENVIO_UNIFICADO]:{session,id:envio._id}},session);
        diferencias||=partidos>0||faltantes>0;
        huevos.push({...h,recepcion:{recibidos,partidos,faltantes,motivo}});
      }
      for(const l of envio.pollos){
        const d=ml.get(String(l.id)),ma=mapaExacto(d.detalles,l.detalles,"productoOrigenId");
        const detalles=l.detalles.map(a=>{
          const x=ma.get(String(a.productoOrigenId));revisado(x.revisado);
          return {productoOrigenId:String(a.productoOrigenId),productoDestinoId:id(x.productoDestinoId),pesoRecibidoKg:cantidad(x.pesoRecibidoKg,true,3),presentacionesRecibidas:x.presentacionesRecibidas==null?null:entero(x.presentacionesRecibidas,true),revisado:true};
        });
        const motivoDiferencias=txt(d.motivoDiferencias);
        const r=await interno(registrarRecepcionEnvioLote,req,{envioId:String(l.id)},{fecha:dia,versionEsperada:l.version,claveOperacion:solicitud,observaciones,motivoDiferencias,detalles},session,envio._id);
        diferencias||=r.envio.diferenciasPendientes;
        pollos.push({...l,recepcion:detalles,motivoDiferencias});
      }
      const control=await controlados(session),especialesRecibidos=new Map();
      const sumarEspecial=(id,q)=>especialesRecibidos.set(String(id),(especialesRecibidos.get(String(id))||0)+q);
      if(control.cfg)for(const h of huevos)sumarEspecial(control.cfg.productoTienditaId,h.recepcion.recibidos/30);
      for(const l of pollos)for(const a of l.recepcion)sumarEspecial(a.productoDestinoId,a.pesoRecibidoKg);
      for(const p of envio.pedidos){
        const d=mp.get(String(p.id)),ma=mapaExacto(d.articulos,p.articulos,"articuloPedidoId");
        const articulos=p.articulos.map(a=>{
          const x=ma.get(String(a.articuloPedidoId));revisado(x.revisado);
          return {articuloPedidoId:String(a.articuloPedidoId),cantidadRecibida:cantidad(x.cantidadRecibida,true),observaciones:txt(x.observaciones,1000)};
        });
        for(const a of p.articulos){
          const recibido=articulos.find(x=>x.articuloPedidoId===String(a.articuloPedidoId));
          if(!recibido.cantidadRecibida||(!a.especial&&!control.ids.has(String(a.productoId))))continue;
          const k=String(a.productoId),saldo=especialesRecibidos.get(k)||0;
          if(recibido.cantidadRecibida>saldo+0.000001)throw fallo(409,"El pedido "+p.numeroPedido+" incluye "+a.descripcion+" con seguimiento especial. Debe recibir la cantidad correspondiente en huevos o pollo del mismo envío.");
          especialesRecibidos.set(k,saldo-recibido.cantidadRecibida);
        }
        let r;
        try{
          r=await interno(recibirDespachoTiendita,req,{id:String(p.pedidoId),envioId:String(p.id)},{version:p.version,articulos,observaciones,...(d.autorizacionDuplicidad?{autorizacionDuplicidad:d.autorizacionDuplicidad}:{})},session,envio._id);
        }catch(error){error.envioPedidoId=String(p.id);throw error;}
        diferencias||=r.envio.tieneNovedades;
        pedidos.push({...p,recepcion:articulos});
      }
      // Agrupar por artículo real de Tiendita: una entrada por producto en el documento.
      const grupos=new Map();
      for(const a of envio.otros){
        const d=mo.get(String(a.productoId));revisado(d.revisado);
        if(!Array.isArray(d.destinos))throw fallo(409,"Actualice la aplicación y seleccione los productos reales de Tiendita.");
        const {q,motivo,conversion,destinos}=normalizarDestinos(a,d);
        if(q!==a.cantidad)diferencias=true;
        const registro={...a,cantidadRecibida:q,observacionesRecepcion:motivo,conversion,entradaId:null,destinos:[],autorizacionManual:req.usuarioCaja.rol==="ADMINISTRADOR"?txt(d.autorizacionManual):""};
        for(const x of destinos){
          const p=await productoValido(x.productoId,T,control,session);
          verificarDestino(a,x,p,conversion);
          const costo=Number(a.precioCompra||0)*x.cantidadOrigen;
          if(!Number.isFinite(costo)||costo<0)throw fallo(409,"Costo de origen inválido de "+a.descripcion+".");
          const destino={...ficha(p),cantidad:x.cantidad,cantidadOrigen:x.cantidadOrigen,costoAsignado:costo,entradaId:null};
          registro.destinos.push(destino);
          const k=String(p._id),g=grupos.get(k)||{p,micro:0,costo:0,lineas:[]};
          g.micro+=Math.round(x.cantidad*1e6);g.costo+=costo;g.lineas.push({registro,destino});grupos.set(k,g);
        }
        otros.push(registro);
      }
      if(grupos.size>200)throw fallo(400,"El envío supera los 200 productos de destino. Revise las presentaciones.");
      for(const {p,micro,costo,lineas} of grupos.values()){
        const q=micro/1e6;
        if(!Number.isFinite(costo)||!Number.isFinite(costo/q))throw fallo(409,"El costo distribuido de "+p.descripcion+" no es válido.");
        await Producto.updateOne({_id:p._id},{$inc:{__v:1}},{session});
        // Comprobar también las cantidades individuales, por si ya se ingresó una parte manualmente.
        const cantidades=[...new Set([q,...lineas.map(l=>l.destino.cantidad)])];
        const posible=await Entrada.exists({productoId:p._id,...filtroSede(T),fecha:fechaDia(dia),cantidad:{$in:cantidades},envioUnificadoId:null,pedidoId:null,loteId:null,movimientoHuevosId:null,gastoId:null}).session(session);
        if(posible&&(req.usuarioCaja.rol!=="ADMINISTRADOR"||lineas.some(l=>!l.registro.autorizacionManual)))throw fallo(409,"Posible entrada duplicada de "+p.descripcion+". La administradora debe revisar la entrada previa y justificar si es otro ingreso.");
        const ent=new Entrada({fecha:fechaDia(dia),sede:T,productoId:p._id,codigo:p.codigo,categoria:p.categoria||"",cantidad:q,observacion:"ENVÍO DEL MONASTERIO",precioCompra:costo/q,precioVenta:Number(p.venta||0),envioUnificadoId:envio._id});
        await ent.save({session});
        for(const l of lineas){
          l.destino.entradaId=ent._id;
          l.destino.precioCompra=l.destino.costoAsignado/l.destino.cantidad;
          if(l.registro.destinos.length===1)l.registro.entradaId=ent._id;
        }
        entradas.push({productoId:p._id,codigo:p.codigo,descripcion:p.descripcion,categoria:p.categoria||"",unidad:p.medida,cantidad:q,precioVenta:Number(p.venta||0),entradaId:ent._id});
      }
      const doc=await documento("ENTRADA",envio._id,envio.numero,dia,T,entradas,req,session);
      envio.set({estado:diferencias?"RECIBIDO_CON_DIFERENCIAS":"RECIBIDO",fechaRecepcion:fechaDia(dia),recibidoPor:req.usuarioCaja._id,nombreRecepcion:persona(req),observacionesRecepcion:observaciones,claveRecepcion:solicitud,huellaRecepcion:huella,pedidos,huevos,pollos,otros,documentoEntradaId:doc?._id||null,referenciaEntrada:doc?.referencia||""});
      await envio.save({session});return envio;
    });
    return res.json({ok:true,envio:publico(e)});
  }catch(e){return err(res,e);}
});
export {normalizarSalida,mapaExacto,normalizarDestinos,verificarDestino};
export default router;
