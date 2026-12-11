function sedeDe(documento){
  return documento.sede===undefined?"TIENDITA":documento.sede;
}
function gramos(valor,permiteNegativo=false){
  if(typeof valor!=="number"||!Number.isFinite(valor))return NaN;
  const resultado=Math.round(valor*1000);
  return Number.isSafeInteger(resultado)&&(permiteNegativo||resultado>=0)&&Math.abs(valor*1000-resultado)<0.000001?resultado:NaN;
}
function dia(valor){
  if(!valor)return "";
  const fecha=new Date(valor);
  return Number.isFinite(fecha.getTime())?fecha.toISOString().slice(0,10):"";
}
export function calcularSaldoConsumoLote({
  loteId,sede,productos=[],entradas=[],salidas=[],vendidos=[],ventas=[],saldosGenerales=null
}){
  const idLote=String(loteId);
  const facturaMap=new Map();
  for(const venta of ventas.filter(item=>sedeDe(item)===sede)){
    const clave=String(venta.factura);
    if(!facturaMap.has(clave))facturaMap.set(clave,[]);
    facturaMap.get(clave).push(venta);
  }
  const entradasSede=entradas.filter(item=>sedeDe(item)===sede);
  const salidasSede=salidas.filter(item=>sedeDe(item)===sede);
  const vendidosSede=vendidos.filter(item=>{
    if(sedeDe(item)!==sede||item.descuentaInventario===false)return false;
    const cabeceras=facturaMap.get(String(item.factura))||[];
    return !(cabeceras.length===1&&(cabeceras[0].estado==="CREDITO"||cabeceras[0].tipoMovimiento==="OTRO_INGRESO"));
  });
  const grupos=new Map();
  for(const entrada of entradasSede){
    if(String(entrada.loteId||"")!==idLote)continue;
    const productoId=String(entrada.productoId);
    if(!grupos.has(productoId))grupos.set(productoId,[]);
    grupos.get(productoId).push(entrada);
  }
  return [...grupos].map(([productoId,ingresos])=>{
    const bloqueos=new Set();
    const producto=productos.find(item=>String(item._id)===productoId&&sedeDe(item)===sede);
    if(!producto)bloqueos.add("El producto no existe en esta sede.");
    const presentacion=ingresos[0].presentacionProduccion;
    if(!["PIEZA","PAQUETE_DOS","SOLO_PESO"].includes(presentacion)){
      bloqueos.add("Las entradas no identifican la presentación del producto.");
    }
    const usaPiezas=presentacion==="PIEZA"||presentacion==="PAQUETE_DOS";
    let saldoGramos=0;
    let saldoPiezas=0;
    let salidasGramos=0;
    let ventasGramos=0;
    let salidasPresentaciones=0;
    let ventasPresentaciones=0;
    const fechas=ingresos.map(item=>dia(item.fecha));
    if(fechas.some(fecha=>!fecha))bloqueos.add("Una entrada no tiene fecha válida.");
    const primeraFecha=fechas.filter(Boolean).sort()[0]||"";
    const esProducto=item=>String(item.productoId)===productoId;
    function cantidadGramos(valor){
      const cantidad=gramos(valor);
      if(!Number.isSafeInteger(cantidad)){
        bloqueos.add("Hay cantidades en kilos que requieren revisión.");
        return 0;
      }
      return cantidad;
    }
    function contarPiezas(item){
      if(!usaPiezas)return 0;
      if(item.presentacionProduccion!==presentacion||!Number.isSafeInteger(item.cantidadPresentaciones)||item.cantidadPresentaciones<=0){
        bloqueos.add("Faltan piezas o paquetes en un movimiento del lote.");
        return 0;
      }
      return item.cantidadPresentaciones;
    }
    for(const ingreso of ingresos){
      if(ingreso.presentacionProduccion!==presentacion){
        bloqueos.add("El producto tiene presentaciones distintas dentro del lote.");
      }
      saldoGramos+=cantidadGramos(ingreso.cantidad);
      saldoPiezas+=contarPiezas(ingreso);
    }
    const ingresadoGramos=saldoGramos;
    const ingresadoPresentaciones=saldoPiezas;
    // SALIDAS DEL LOTE
    for(const salida of salidasSede.filter(esProducto)){
      const loteSalida=String(salida.loteId||"");
      const fechaSalida=dia(salida.fecha);
      if(loteSalida===idLote){
        if(!fechaSalida||fechaSalida<primeraFecha){
          bloqueos.add("Existe una salida con fecha inválida o anterior a la producción.");
        }
        const peso=cantidadGramos(salida.cantidad);
        const piezas=contarPiezas(salida);
        saldoGramos-=peso;
        saldoPiezas-=piezas;
        salidasGramos+=peso;
        salidasPresentaciones+=piezas;
      }else if(!loteSalida&&(!fechaSalida||fechaSalida>=primeraFecha)){
        bloqueos.add("Hay salidas sin lote identificado desde que ingresó esta producción.");
      }
    }
    // VENTAS DEL LOTE
    const ventasPendientes=[];
    for(const vendido of vendidosSede.filter(esProducto)){
      const loteVenta=String(vendido.loteId||"");
      if(loteVenta&&loteVenta!==idLote)continue;
      const cabeceras=facturaMap.get(String(vendido.factura))||[];
      if(cabeceras.length!==1){
        bloqueos.add("Hay ventas sin una cabecera de factura única.");
        continue;
      }
      const fechaVenta=dia(cabeceras[0].fecha);
      if(!fechaVenta){
        bloqueos.add("Hay ventas con fecha inválida.");
        continue;
      }
      if(loteVenta===idLote){
        if(fechaVenta<primeraFecha){
          bloqueos.add("Existe una venta anterior a la producción del lote.");
        }
        const peso=cantidadGramos(vendido.cantidad);
        const piezas=contarPiezas(vendido);
        saldoGramos-=peso;
        saldoPiezas-=piezas;
        ventasGramos+=peso;
        ventasPresentaciones+=piezas;
        continue;
      }
      if(fechaVenta>=primeraFecha){
        bloqueos.add("Hay ventas sin lote identificado desde que ingresó esta producción.");
        ventasPendientes.push({
          vendidoId:vendido._id,
          factura:vendido.factura,
          fecha:fechaVenta,
          cantidad:vendido.cantidad
        });
      }
    }
    // COMPROBAR EXISTENCIA GENERAL
    let general;
    if(saldosGenerales){
      const saldo=saldosGenerales.get(productoId);
      general=saldo?.stockReal==null?NaN:gramos(saldo.stockReal,true);
      for(const incidencia of saldo?.incidencias||[]){
        bloqueos.add(incidencia);
      }
    }else{
      general=gramos(producto?.stock??0,true);
      for(const entrada of entradasSede.filter(esProducto)){
        general+=cantidadGramos(entrada.cantidad);
      }
      for(const salida of salidasSede.filter(esProducto)){
        general-=cantidadGramos(salida.cantidad);
      }
      for(const vendido of vendidosSede.filter(esProducto)){
        general-=cantidadGramos(vendido.cantidad);
      }
    }
    if(![saldoGramos,general,saldoPiezas].every(Number.isSafeInteger)||saldoGramos<0||general<0||(usaPiezas&&saldoPiezas<0)){
      bloqueos.add("Las existencias requieren revisión antes de registrar movimientos.");
    }else if(saldoGramos>general){
      bloqueos.add("La existencia general del producto no respalda el saldo del lote.");
    }
    if(usaPiezas&&((saldoGramos===0)!==(saldoPiezas===0))){
      bloqueos.add("El saldo de kilos y piezas o paquetes no es consistente.");
    }
    const verificado=bloqueos.size===0;
    return {
      productoId,
      codigo:producto?.codigo??ingresos[0].codigo,
      descripcion:producto?.descripcion||"Producto no disponible",
      presentacion,
      ingresadoKg:ingresadoGramos/1000,
      ingresadoPresentaciones:usaPiezas?ingresadoPresentaciones:null,
      salidasKg:salidasGramos/1000,
      salidasPresentaciones:usaPiezas?salidasPresentaciones:null,
      ventasKg:ventasGramos/1000,
      ventasPresentaciones:usaPiezas?ventasPresentaciones:null,
      saldoIdentificadoKg:saldoGramos/1000,
      saldoIdentificadoPresentaciones:usaPiezas?saldoPiezas:null,
      existenciaGeneralKg:Number.isSafeInteger(general)?general/1000:null,
      disponibleKg:verificado?saldoGramos/1000:null,
      presentacionesDisponibles:verificado&&usaPiezas?saldoPiezas:null,
      habilitado:verificado&&saldoGramos>0&&(!usaPiezas||saldoPiezas>0),
      requiereConciliacion:ventasPendientes.length>0,
      ventasPendientes,
      bloqueos:[...bloqueos]
    };
  }).sort((a,b)=>a.descripcion.localeCompare(b.descripcion,"es",{
    sensitivity:"base",numeric:true
  }));
}