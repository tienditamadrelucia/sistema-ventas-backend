import Moneda from "../models/dbMoneda.js";
import Ventas from "../models/dbVentas.js";
import CuentaBancaria from "../models/CuentaBancaria.js";
import ConciliacionBancaria from "../models/ConciliacionBancaria.js";
import {fallo,diaComercial,comprobarAcceso} from "../utils/controlCaja.js";

// =========================================================
// PAGOS NO REALIZADOS EN EFECTIVO
// =========================================================
export const CAMPOS_PAGO_BANCARIO=[
  {campo:"transferenciaP",moneda:"COP",metodo:"TRANSFERENCIA",ref:"referenciaP",banco:"bancoP"},
  {campo:"transferenciaBs",moneda:"BS",metodo:"TRANSFERENCIA",ref:"referenciaTBs",banco:"bancoTBs"},
  {campo:"pagomovilBs",moneda:"BS",metodo:"PAGO_MOVIL",ref:"referenciaPMBs",banco:"bancoPMBs"},
  {campo:"puntoBs",moneda:"BS",metodo:"PUNTO",ref:"refPunto",lote:"lotePunto"},
  {campo:"zelle",moneda:"USD",metodo:"ZELLE",ref:"referenciaZ",banco:"bancoZ"},
  {campo:"paypal",moneda:"USD",metodo:"PAYPAL",ref:"referenciaPaypal"},
  {campo:"binanceUSDT",moneda:"USDT",metodo:"BINANCE",ref:"referenciaBinance"}
];

const SEDES=["TIENDITA","MONASTERIO"];
const OPERACIONES=["VENTA","ABONO DE CREDITO"];
const ESTADOS=["TODOS","PENDIENTE","CONCILIADO","REVISAR"];
const texto=v=>String(v??"").trim();
const fechaDia=v=>new Date(diaComercial(v)+"T00:00:00.000Z");
const sedeReal=m=>m.sede??"TIENDITA";
const porSede=s=>s==="MONASTERIO"?{sede:s}:{
  $or:[{sede:s},{sede:{$exists:false}}]
};
const claveFactura=(s,f)=>s+":"+f;

// CONVERTIR A UNIDADES ENTERAS
export function unidadesBancarias(valor,moneda){
  if(typeof valor!=="number"||!Number.isFinite(valor)||valor<=0)return null;
  const fijo=valor.toFixed(moneda==="USDT"?8:2);
  if(Number(fijo)!==valor)return null;
  const u=Number(fijo.replace(".",""));
  return Number.isSafeInteger(u)&&u>0?u:null;
}

export function normalizarBanco(valor){
  const n=texto(valor).normalize("NFD")
    .replace(/[\u0300-\u036f]/g,"")
    .toUpperCase().replace(/[^A-Z0-9]/g,"");

  const nombres={
    BNC:"BNC",
    NACIONALDECREDITO:"BNC",
    BANCONACIONALDECREDITO:"BNC",
    BDV:"BDV",
    VENEZUELA:"BDV",
    BANCODEVENEZUELA:"BDV",
    BDT:"BDT",
    TESORO:"BDT",
    BANCODELTESORO:"BDT",
    BINANCEPAY:"BINANCE"
  };
  return nombres[n]||n;
}

// COMPARAR REFERENCIAS SIN ELIMINAR CEROS A LA IZQUIERDA
export function tipoCoincidenciaReferencia(a,b){
  const x=texto(a),y=texto(b);
  if(x&&x===y)return "COMPLETA";
  const digitos=v=>/^[0-9\s-]+$/.test(v)?v.replace(/[\s-]/g,""):"";
  const nx=digitos(x),ny=digitos(y);
  return nx.length>=6&&ny.length>=6&&nx.slice(-6)===ny.slice(-6)
    ?"ULTIMOS_6":"";
}

// DETERMINAR CUENTA RECEPTORA
export function cuentaSugerida(pago,cuentas){
  const banco=normalizarBanco(pago.banco);
  const plataforma=["ZELLE","PAYPAL","BINANCE"].includes(pago.metodo);

  if(!banco&&!plataforma&&pago.metodo!=="PUNTO")return null;

  const candidatas=cuentas.filter(c=>
    c.activa&&c.moneda===pago.moneda&&
    c.sedesOperacion.includes(pago.sede)&&
    c.metodos.includes(pago.metodo)&&
    (banco?normalizarBanco(c.banco)===banco:
      plataforma?normalizarBanco(c.banco)===pago.metodo:true)
  );

  return candidatas.length===1?candidatas[0]:null;
}

// SEPARAR CADA MÉTODO DE UN PAGO MIXTO
export function extraerPagosBancarios(m){
  if(!OPERACIONES.includes(m.operacion))return [];

  return CAMPOS_PAGO_BANCARIO.flatMap(c=>{
    const valor=m[c.campo];
    if(valor==null||valor===0)return [];
    const montoUnidades=unidadesBancarias(valor,c.moneda);

    return [{
      monedaId:String(m._id),
      clave:String(m._id)+":"+c.campo,
      campo:c.campo,
      sede:sedeReal(m),
      fecha:fechaDia(m.fecha),
      factura:m.factura,
      operacion:m.operacion,
      moneda:c.moneda,
      metodo:c.metodo,
      monto:typeof valor==="number"&&Number.isFinite(valor)?valor:null,
      montoUnidades,
      referencia:texto(m[c.ref]),
      banco:c.banco?texto(m[c.banco]):"",
      lote:c.lote?texto(m[c.lote]):""
    }];
  });
}

// COMPARAR CON LA COPIA GUARDADA AL CONCILIAR
function pagoSinCambios(p,s){
  return p.montoUnidades===s.montoUnidades&&
    p.sede===s.sede&&p.factura===s.factura&&
    p.operacion===s.operacion&&
    p.fecha.getTime()===new Date(s.fecha).getTime()&&
    p.referencia===texto(s.referencia)&&
    p.banco===texto(s.banco)&&p.lote===texto(s.lote);
}

// PROCESAR CONSULTAS POR LOTES
async function porLotes(valores,consultar){
  const salida=[];
  for(let i=0;i<valores.length;i+=500){
    salida.push(...await consultar(valores.slice(i,i+500)));
  }
  return salida;
}

const opcion=(v,opciones,nombre,defecto="TODOS")=>{
  const valor=v??defecto;
  if(typeof valor!=="string"||!opciones.includes(valor)){
    throw fallo(400,nombre+" inválido.");
  }
  return valor;
};

// =========================================================
// CONSULTAR PAGOS BANCARIOS
// =========================================================
export async function consultarPagosBancarios(req,res){
  try{
    const q=req.query;
    const sede=opcion(q.sede,[...SEDES,"TODAS"],"Sede","TIENDITA");
    const sedes=sede==="TODAS"?SEDES:[sede];

    for(const s of sedes)comprobarAcceso(req,s);

    if(!/^\d{4}-\d{2}-\d{2}$/.test(q.desde||"")||
       !/^\d{4}-\d{2}-\d{2}$/.test(q.hasta||"")||
       typeof q.desde!=="string"||typeof q.hasta!=="string"){
      throw fallo(400,"Indique las fechas desde y hasta.");
    }

    const inicio=fechaDia(q.desde);
    const ultimo=fechaDia(q.hasta);
    const fin=new Date(ultimo.getTime()+86400000);

    if(inicio>ultimo||fin-inicio>93*86400000){
      throw fallo(400,"Seleccione un período válido de hasta 93 días.");
    }

    const moneda=opcion(q.moneda,["TODOS","COP","BS","USD","USDT"],"Moneda");
    const metodo=opcion(q.metodo,[
      "TODOS",...new Set(CAMPOS_PAGO_BANCARIO.map(c=>c.metodo))
    ],"Método");
    const estado=opcion(q.estado,ESTADOS,"Estado");
    const operacion=opcion(q.operacion,["TODOS",...OPERACIONES],"Operación");
    const banco=texto(q.banco);
    const cuentaId=texto(q.cuentaId);
    const buscar=texto(q.buscar).toUpperCase();

    if(banco.length>150||buscar.length>150||
      (cuentaId&&!["TODOS","SIN_ASIGNAR"].includes(cuentaId)&&
        !/^[a-fA-F0-9]{24}$/.test(cuentaId))){
      throw fallo(400,"Revise los filtros de búsqueda.");
    }

    const filtroSede=sedes.length===2?{
      $or:[{sede:{$in:SEDES}},{sede:{$exists:false}}]
    }:porSede(sede);

    const cuentas=await CuentaBancaria.find({
      sedesOperacion:{$in:sedes}
    }).select(
      "codigo nombre banco moneda sedeTitular sedesOperacion metodos activa"
    ).lean();

    if(cuentaId&&!["TODOS","SIN_ASIGNAR"].includes(cuentaId)&&
      !cuentas.some(c=>String(c._id)===cuentaId)){
      throw fallo(403,"No tiene acceso a esta cuenta.");
    }

    // CONSULTAR INGRESOS ELECTRÓNICOS
    const campos=CAMPOS_PAGO_BANCARIO.filter(c=>
      (moneda==="TODOS"||c.moneda===moneda)&&
      (metodo==="TODOS"||c.metodo===metodo)
    );

    const filtro={$and:[
      filtroSede,
      {fecha:{$gte:inicio,$lt:fin}},
      {operacion:{$in:operacion==="TODOS"?OPERACIONES:[operacion]}},
      {$or:campos.map(c=>({[c.campo]:{$exists:true,$nin:[0,null]}}))}
    ]};

    const movimientos=campos.length?await Moneda.find(filtro)
      .sort({fecha:1,_id:1}).limit(10001).lean():[];

    if(movimientos.length>10000){
      throw fallo(400,"Hay demasiados movimientos. Reduzca el período.");
    }

    const pagos=movimientos.flatMap(extraerPagosBancarios)
      .filter(p=>
        (moneda==="TODOS"||p.moneda===moneda)&&
        (metodo==="TODOS"||p.metodo===metodo)
      );

    // CONSULTAR FACTURAS POR SEDE
    const facturas=new Map();

    for(const s of sedes){
      const numeros=[...new Set(
        pagos.filter(p=>p.sede===s)
          .map(p=>p.factura).filter(n=>Number.isFinite(n))
      )];

      const ventas=await porLotes(numeros,lote=>Ventas.find({
        factura:{$in:lote},...porSede(s)
      }).select(
        "factura sede cliente usuario tipoMovimiento conceptoIngreso"
      ).lean());

      for(const v of ventas){
        const k=claveFactura(s,v.factura);
        if(!facturas.has(k))facturas.set(k,[]);
        facturas.get(k).push(v);
      }
    }

    // CONSULTAR CONCILIACIONES VIGENTES
    const conciliaciones=await porLotes(
      pagos.map(p=>p.clave),
      claves=>ConciliacionBancaria.find({
        estado:"VIGENTE","pagos.clave":{$in:claves}
      }).select("cuentaId pagos").lean()
    );

    const conciliados=new Map();
    const claves=new Set(pagos.map(p=>p.clave));

    for(const c of conciliaciones){
      for(const p of c.pagos){
        if(claves.has(p.clave)){
          conciliados.set(p.clave,{
            id:sedes.includes(p.sede)?String(c._id):null,
            cuentaId:sedes.includes(p.sede)?String(c.cuentaId):null,
            pago:p
          });
        }
      }
    }

    // COMPLETAR INFORMACIÓN Y SEÑALAR INCONSISTENCIAS
    const lista=[];

    for(const p of pagos){
      const ventas=facturas.get(claveFactura(p.sede,p.factura))||[];
      const v=ventas.length===1?ventas[0]:null;
      const c=conciliados.get(p.clave);
      const sugerida=cuentaSugerida(p,cuentas);
      const cuenta=c?cuentas.find(a=>
        String(a._id)===c.cuentaId&&a.sedesOperacion.includes(p.sede)
      ):sugerida;

      const alertas=[];
      if(p.montoUnidades===null)alertas.push("IMPORTE INVALIDO");
      if(!v)alertas.push(ventas.length?"FACTURA DUPLICADA":"FACTURA NO ENCONTRADA");
      if(!p.referencia)alertas.push("SIN REFERENCIA");
      if(p.metodo==="PUNTO"&&!p.lote)alertas.push("SIN LOTE");
      if(!cuenta)alertas.push("CUENTA SIN ASIGNAR");
      if(c&&!pagoSinCambios(p,c.pago)){
        alertas.push("PAGO MODIFICADO DESPUES DE CONCILIAR");
      }

      const situacion=alertas.length?"REVISAR":c?"CONCILIADO":"PENDIENTE";

      const fila={
        ...p,
        ventaId:v?String(v._id):null,
        cliente:v?.cliente||v?.conceptoIngreso||"",
        usuarioVenta:v?.usuario||"",
        tipoMovimiento:v?(v.tipoMovimiento||"VENTA"):null,
        cuentaId:cuenta?String(cuenta._id):null,
        cuenta:cuenta?.nombre||"",
        bancoCuenta:cuenta?.banco||p.banco,
        estado:situacion,
        conciliacionId:c?.id||null,
        alertas
      };

      if(estado!=="TODOS"&&fila.estado!==estado)continue;
      if(cuentaId==="SIN_ASIGNAR"&&fila.cuentaId)continue;
      if(cuentaId&&!["TODOS","SIN_ASIGNAR"].includes(cuentaId)&&
        fila.cuentaId!==cuentaId)continue;
      if(banco&&banco!=="TODOS"&&
        normalizarBanco(fila.bancoCuenta)!==normalizarBanco(banco))continue;
      if(buscar&&![fila.factura,fila.cliente,fila.referencia,fila.lote].some(x=>
        texto(x).toUpperCase().includes(buscar))&&
        tipoCoincidenciaReferencia(fila.referencia,buscar)!=="ULTIMOS_6")continue;

      lista.push(fila);
    }

    // SUMAR POR MONEDA
    const resumen={};

    for(const m of ["COP","BS","USD","USDT"]){
      resumen[m]={
        cantidad:0,totalUnidades:0,
        conciliadoUnidades:0,pendienteUnidades:0,
        revisarUnidades:0,invalidos:0
      };
    }

    for(const p of lista){
      const r=resumen[p.moneda];
      r.cantidad++;

      if(p.montoUnidades===null){
        r.invalidos++;
        continue;
      }

      r.totalUnidades+=p.montoUnidades;
      const campo=p.estado==="CONCILIADO"?"conciliadoUnidades":
        p.estado==="PENDIENTE"?"pendienteUnidades":"revisarUnidades";

      r[campo]+=p.montoUnidades;

      if(!Number.isSafeInteger(r.totalUnidades)){
        throw fallo(400,"Reduzca el período para calcular totales seguros.");
      }
    }

    return res.json({
      ok:true,
      pagos:lista,
      resumen,
      cuentas,
      total:lista.length,
      puedeConciliar:req.usuarioCaja?.rol==="ADMINISTRADOR"
    });

  }catch(error){
    if(!error.estado){
      console.error("Error consultando pagos bancarios:",error);
    }
    return res.status(error.estado||500).json({
      ok:false,
      mensaje:error.estado?error.message:"No se pudieron consultar los pagos bancarios."
    });
  }
}