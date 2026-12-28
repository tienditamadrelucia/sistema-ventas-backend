import {createHash} from "node:crypto";
import CuentaBancaria from "../models/CuentaBancaria.js";
import MovimientoBancario from "../models/MovimientoBancario.js";
import {fallo,diaComercial} from "../utils/controlCaja.js";
import {traducirErrorTransaccion} from "../utils/transaccionCaja.js";
import {
  exigirAdministradorBancario,obtenerCuentaBancaria,
  convertirImporteBancario,transaccionBancaria
} from "./con_movimientosBancarios.js";

// =========================================================
// NORMALIZAR FILAS DEL ESTADO BANCARIO
// =========================================================
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");

const texto=(v,max,nombre)=>{
  if(v==null)v="";
  if(typeof v!=="string"||v.trim().length>max){
    throw fallo(400,"Revise "+nombre+".");
  }
  return v.trim();
};

const ref=v=>String(v??"").trim().toUpperCase();
const base=f=>[diaComercial(f.fecha),f.tipo,f.montoUnidades];
const firma=f=>JSON.stringify([...base(f),ref(f.referencia),ref(f.lote)]);
const grupo=f=>JSON.stringify(base(f));
const tieneId=f=>f.claveOrigen?.startsWith("BANCO:");

function normalizar(f,cuenta){
  if(!f||typeof f!=="object"||Array.isArray(f)){
    throw fallo(400,"Fila inválida.");
  }
  if(typeof f.fecha!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(f.fecha)){
    throw fallo(400,"Use fecha AAAA-MM-DD.");
  }

  const fecha=diaComercial(f.fecha);

  if(!["INGRESO","EGRESO"].includes(f.tipo)){
    throw fallo(400,"Indique INGRESO o EGRESO.");
  }

  const metodo=f.metodo??"";

  if(!["",...cuenta.metodos].includes(metodo)){
    throw fallo(400,"Método incompatible con la cuenta.");
  }
  if(f.moneda!=null&&f.moneda!==cuenta.moneda){
    throw fallo(400,"Moneda incompatible con la cuenta.");
  }

  const montoUnidades=convertirImporteBancario(f.monto,cuenta.moneda);
  const datos={
    fecha,
    tipo:f.tipo,
    metodo,
    montoUnidades,
    referencia:texto(f.referencia,150,"la referencia"),
    lote:texto(f.lote,80,"el lote"),
    descripcion:texto(f.descripcion,500,"la descripción")
  };

  const idBanco=texto(f.idBanco,200,"el identificador bancario");

  // IDENTIFICADOR INDEPENDIENTE DEL ARCHIVO Y DE LA FILA
  datos.claveOrigen=idBanco
    ?"BANCO:"+hash(idBanco)
    :"DATOS:"+hash(firma(datos));

  return datos;
}

function solicitud(req){
  const b=req.body||{};
  if(!["EXCEL","CSV","TABLA"].includes(b.origen)){
    throw fallo(400,"Origen de importación inválido.");
  }
  if(!Array.isArray(b.filas)||!b.filas.length||b.filas.length>500){
    throw fallo(400,"Importe entre 1 y 500 movimientos por operación.");
  }
  return b;
}

function responderError(res,error){
  const e=traducirErrorTransaccion(error);

  if(e.name==="ValidationError"){
    return res.status(400).json({
      ok:false,
      mensaje:"Revise las filas del estado bancario."
    });
  }

  if(!e.estado)console.error("Error importando movimientos:",e);

  return res.status(e.estado||500).json({
    ok:false,
    mensaje:e.estado?e.message:"No se pudo completar la importación.",
    ...(e.filas?{filas:e.filas}:{})
  });
}

// =========================================================
// DETECTAR DUPLICADOS Y MOVIMIENTOS AMBIGUOS
// =========================================================
function posibleDuplicado(a,b){
  if(grupo(a)!==grupo(b))return false;

  // DOS IDENTIFICADORES BANCARIOS DISTINTOS PUEDEN
  // CORRESPONDER A OPERACIONES DEL MISMO IMPORTE
  if(tieneId(a)&&tieneId(b)&&a.claveOrigen!==b.claveOrigen){
    return false;
  }

  for(const campo of ["referencia","lote"]){
    const x=ref(a[campo]),y=ref(b[campo]);
    if(x&&y&&x!==y)return false;
  }
  return true;
}

async function revisarFilas(b,cuenta,session=null){
  const filas=b.filas.map((f,i)=>{
    try{
      return {
        fila:i+1,
        ...normalizar(f,cuenta),
        estado:"NUEVO",
        mensaje:"Listo para importar."
      };
    }catch(error){
      if(!error.estado)throw error;
      return {
        fila:i+1,
        estado:"ERROR",
        mensaje:error.message
      };
    }
  });

  const validas=filas.filter(f=>f.estado==="NUEVO");
  if(!validas.length)return filas;

  const marcar=(f,estado,mensaje)=>{
    f.estado=estado;
    f.mensaje=mensaje;
  };

  // DETECTAR REPETICIONES DENTRO DEL ARCHIVO
  for(let i=0;i<validas.length;i++){
    for(let j=i+1;j<validas.length;j++){
      const a=validas[i],c=validas[j];

      if(a.claveOrigen===c.claveOrigen||posibleDuplicado(a,c)){
        marcar(a,"REVISAR","Hay filas iguales o ambiguas en el archivo.");
        marcar(c,"REVISAR","Hay filas iguales o ambiguas en el archivo.");
      }
    }
  }

  const claves=validas.map(f=>f.claveOrigen);

  const grupos=new Map(validas.map(f=>[grupo(f),{
    fecha:new Date(f.fecha+"T00:00:00.000Z"),
    tipo:f.tipo,
    montoUnidades:f.montoUnidades
  }]));

  // CONSULTAR MOVIMIENTOS EXISTENTES
  const existentes=await MovimientoBancario.find({
    cuentaId:cuenta._id,
    $or:[
      {claveOrigen:{$in:claves}},
      ...grupos.values()
    ]
  })
    .select("fecha tipo metodo montoUnidades referencia lote claveOrigen estado")
    .session(session)
    .limit(10001)
    .lean();

  if(existentes.length>10000){
    throw fallo(400,"Reduzca la cantidad de movimientos a importar.");
  }

  const porClave=new Map(existentes.map(m=>[m.claveOrigen,m]));
  const porGrupo=new Map();

  for(const m of existentes){
    const k=grupo(m);
    if(!porGrupo.has(k))porGrupo.set(k,[]);
    porGrupo.get(k).push(m);
  }

  // COMPARAR CON LOS MOVIMIENTOS REGISTRADOS
  for(const f of validas){
    if(f.estado!=="NUEVO")continue;

    const m=porClave.get(f.claveOrigen);

    if(m){
      f.movimientoId=String(m._id);

      if(firma(f)!==firma(m)||(f.metodo&&m.metodo&&f.metodo!==m.metodo)){
        marcar(f,"REVISAR","El identificador ya existe con datos diferentes.");
      }else if(m.estado!=="ACTIVO"){
        marcar(f,"ANULADO","Este movimiento ya fue anulado.");
      }else{
        marcar(f,"EXISTENTE","Este movimiento ya está registrado.");
      }
      continue;
    }

    const parecidos=(porGrupo.get(grupo(f))||[])
      .filter(m=>posibleDuplicado(f,m));

    if(parecidos.length){
      f.movimientosPosibles=parecidos.map(m=>String(m._id));
      marcar(f,"REVISAR","Hay posibles duplicados en la cuenta bancaria.");
    }
  }

  return filas;
}

// =========================================================
// RESUMEN DE LA IMPORTACIÓN
// =========================================================
function resumen(filas){
  const r={
    NUEVO:0,
    EXISTENTE:0,
    REVISAR:0,
    ANULADO:0,
    ERROR:0,
    ingresosUnidades:0,
    egresosUnidades:0
  };

  for(const f of filas){
    r[f.estado]++;

    if(f.estado==="NUEVO"){
      r[f.tipo==="INGRESO"?"ingresosUnidades":"egresosUnidades"]+=f.montoUnidades;
    }
  }

  if(!Object.values(r).every(Number.isSafeInteger)){
    throw fallo(400,"Reduzca los importes del lote.");
  }

  return r;
}

// =========================================================
// VISTA PREVIA SIN GUARDAR
// =========================================================
export async function previsualizarImportacionBancaria(req,res){
  try{
    exigirAdministradorBancario(req);

    const b=solicitud(req);
    const cuenta=await obtenerCuentaBancaria(req,b.cuentaId);

    if(!cuenta.activa){
      throw fallo(409,"La cuenta está inactiva.");
    }

    const filas=await revisarFilas(b,cuenta);

    return res.json({
      ok:true,
      moneda:cuenta.moneda,
      filas,
      resumen:resumen(filas)
    });
  }catch(error){
    return responderError(res,error);
  }
}

// =========================================================
// CONFIRMAR IMPORTACIÓN EN UNA SOLA TRANSACCIÓN
// =========================================================
export async function confirmarImportacionBancaria(req,res){
  try{
    exigirAdministradorBancario(req);
    const b=solicitud(req);

    const datos=await transaccionBancaria(async session=>{
      const cuenta=await obtenerCuentaBancaria(req,b.cuentaId,session);

      if(!cuenta.activa){
        throw fallo(409,"La cuenta está inactiva.");
      }

      // PROTEGER CONTRA REGISTROS SIMULTÁNEOS
      const bloqueo=await CuentaBancaria.collection.updateOne(
        {_id:cuenta._id,activa:true},
        {$inc:{__v:1}},
        {session}
      );

      if(bloqueo.matchedCount!==1){
        throw fallo(409,"La cuenta bancaria cambió.");
      }

      // VOLVER A VALIDAR ANTES DE GUARDAR
      const filas=await revisarFilas(b,cuenta,session);
      const totales=resumen(filas);

      if(filas.some(f=>!["NUEVO","EXISTENTE"].includes(f.estado))){
        const error=fallo(
          409,
          "Revise las filas observadas. No se importó ningún movimiento."
        );
        error.filas=filas;
        throw error;
      }

      const nuevas=filas.filter(f=>f.estado==="NUEVO");

      const documentos=nuevas.map(f=>({
        cuentaId:cuenta._id,
        moneda:cuenta.moneda,
        fecha:new Date(f.fecha+"T00:00:00.000Z"),
        tipo:f.tipo,
        metodo:f.metodo,
        montoUnidades:f.montoUnidades,
        referencia:f.referencia,
        lote:f.lote,
        descripcion:f.descripcion,
        claveOrigen:f.claveOrigen,
        origen:b.origen,
        registradoPor:req.usuarioCaja._id
      }));

      const creados=documentos.length
        ?await MovimientoBancario.insertMany(
          documentos,{session,ordered:true}
        )
        :[];

      return {
        creados:creados.length,
        existentes:totales.EXISTENTE,
        movimientos:creados,
        resumen:totales
      };
    });

    return res.status(datos.creados?201:200).json({
      ok:true,
      ...datos,
      mensaje:"Importación bancaria completada."
    });

  }catch(error){
    return responderError(res,error);
  }
}