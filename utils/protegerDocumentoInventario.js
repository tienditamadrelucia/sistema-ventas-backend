import mongoose from "mongoose";
import DocumentoInventario from "../models/DocumentoInventario.js";
import Entrada from "../models/Entrada.js";
export async function protegerDocumentoInventario(req,res,next){
  try{
    if(!["PUT","PATCH","DELETE"].includes(req.method))return next();
    const id=req.params.id;
    if(typeof id!=="string"||!/^[a-f\d]{24}$/i.test(id))return next();
    const movimientoId=new mongoose.Types.ObjectId(id);
    const session=req.cajaMongo||null;
    let campo;
    if(req.baseUrl.includes("entradas")){
      campo="detalles.entradaId";
      const entrada=await Entrada.findById(movimientoId)
        .select("pedidoId despachoPedidoId articuloPedidoId")
        .session(session).lean();
      if(entrada&&(entrada.pedidoId||entrada.despachoPedidoId||entrada.articuloPedidoId)){
        const mensaje="Esta entrada fue generada automáticamente desde Pedidos. No puede modificarla ni eliminarla desde Inventario.";
        return res.status(409).json({ok:false,error:mensaje,mensaje});
      }
    }else if(req.baseUrl.includes("salidas")){
      campo="detalles.salidaId";
    }else{
      const mensaje="No se pudo identificar la ruta del movimiento.";
      return res.status(500).json({ok:false,error:mensaje,mensaje});
    }
    const documento=await DocumentoInventario.findOne({[campo]:movimientoId})
      .select("_id").session(session).lean();
    if(documento){
      const mensaje="Este artículo pertenece a un documento de inventario. Consulte y corrija el documento completo desde Entradas y Salidas. Si está verificado, la administradora debe reabrirlo primero.";
      return res.status(409).json({ok:false,error:mensaje,mensaje});
    }
    return next();
  }catch(error){
    console.error("Error comprobando documento de inventario:",error);
    const mensaje="No se pudo comprobar si el movimiento pertenece a un documento. Intente nuevamente.";
    return res.status(500).json({ok:false,error:mensaje,mensaje});
  }
}