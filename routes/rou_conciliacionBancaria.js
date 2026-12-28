// =========================================================
// LISTAR MOVIMIENTOS REALES DE UNA CUENTA
// =========================================================
export async function listarMovimientosBancarios(req,res){
  try{
    await obtenerCuentaBancaria(req,req.query.cuentaId);

    const desde=fechaBanco(req.query.desde);
    const hasta=fechaBanco(req.query.hasta);
    const fin=new Date(hasta.getTime()+86400000);

    if(desde>hasta||fin-desde>93*86400000){
      throw fallo(400,"Seleccione un período válido de hasta 93 días.");
    }

    const estado=opcion(
      req.query.estado,
      ["TODOS","ACTIVO","ANULADO"],
      "Estado","ACTIVO"
    );

    const tipo=opcion(
      req.query.tipo,
      ["TODOS","INGRESO","EGRESO"],
      "Tipo","TODOS"
    );

    const situacion=opcion(
      req.query.situacion,
      ["TODOS","PENDIENTE","CONCILIADO","CLASIFICADO","ANULADO","NO_APLICA"],
      "Situación","TODOS"
    );

    const buscar=texto(req.query.buscar,150,"la búsqueda").toUpperCase();

    const filtro={
      cuentaId:req.query.cuentaId,
      fecha:{$gte:desde,$lt:fin}
    };

    if(estado!=="TODOS")filtro.estado=estado;
    if(tipo!=="TODOS")filtro.tipo=tipo;

    const movimientos=await MovimientoBancario.find(filtro)
      .sort({fecha:1,_id:1})
      .limit(10001)
      .lean();

    if(movimientos.length>10000){
      throw fallo(400,"Hay demasiados movimientos. Reduzca el período.");
    }

    // CARGAR CONCILIACIONES Y CLASIFICACIONES
    const conc=new Map();

    for(let i=0;i<movimientos.length;i+=500){
      const ids=movimientos.slice(i,i+500).map(m=>m._id);

      const lista=await ConciliacionBancaria.find({
        movimientoId:{$in:ids},
        estado:"VIGENTE"
      })
        .select("movimientoId tipo clasificacion sedeClasificacion")
        .lean();

      for(const c of lista){
        conc.set(String(c.movimientoId),c);
      }
    }

    // DETERMINAR EL ESTADO DE CADA MOVIMIENTO
    const filas=movimientos.map(m=>{
      const c=conc.get(String(m._id));

      const estadoConciliacion=
        m.estado==="ANULADO"?"ANULADO":
        c?(c.tipo==="PAGOS"?"CONCILIADO":"CLASIFICADO"):
        m.tipo==="EGRESO"?"NO_APLICA":"PENDIENTE";

      return {
        ...m,
        estadoConciliacion,
        tipoConciliacion:c?.tipo||null,
        clasificacion:c?.clasificacion||"",
        sedeClasificacion:c?.sedeClasificacion||"",
        conciliacionId:c?String(c._id):null
      };
    }).filter(m=>
      (situacion==="TODOS"||m.estadoConciliacion===situacion)&&
      (!buscar||[m.referencia,m.lote,m.descripcion].some(
        t=>String(t??"").toUpperCase().includes(buscar)
      ))
    );

    // TOTALES SEPARADOS
    const resumen={
      ingresosUnidades:0,
      egresosUnidades:0,
      pendientesUnidades:0,
      conciliadosUnidades:0,
      clasificadosIngresosUnidades:0,
      clasificadosEgresosUnidades:0
    };

    for(const m of filas){
      if(m.estado!=="ACTIVO")continue;

      if(m.tipo==="INGRESO"){
        resumen.ingresosUnidades+=m.montoUnidades;
      }else{
        resumen.egresosUnidades+=m.montoUnidades;
      }

      if(m.estadoConciliacion==="PENDIENTE"){
        resumen.pendientesUnidades+=m.montoUnidades;
      }

      if(m.estadoConciliacion==="CONCILIADO"){
        resumen.conciliadosUnidades+=m.montoUnidades;
      }

      if(m.estadoConciliacion==="CLASIFICADO"){
        const campo=m.tipo==="INGRESO"
          ?"clasificadosIngresosUnidades"
          :"clasificadosEgresosUnidades";

        resumen[campo]+=m.montoUnidades;
      }
    }

    if(Object.values(resumen).some(n=>!Number.isSafeInteger(n))){
      throw fallo(400,"Reduzca el período para calcular los totales.");
    }

    return res.json({
      ok:true,
      movimientos:filas,
      resumen,
      total:filas.length,
      puedeConciliar:req.usuarioCaja.rol==="ADMINISTRADOR"
    });

  }catch(error){
    return responderError(res,error);
  }
}