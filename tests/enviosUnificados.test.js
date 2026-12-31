import {test} from "node:test";
import assert from "node:assert/strict";
import {normalizarSalida,mapaExacto} from "../routes/rou_enviosUnificados.js";
import EnvioUnificado from "../models/EnvioUnificado.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import EnvioPedido from "../models/EnvioPedido.js";
import EnvioLote from "../models/EnvioLote.js";
import {MovimientoHuevos} from "../models/Huevos.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import {ENVIO_UNIFICADO} from "../utils/envioUnificadoInterno.js";
const a="000000000000000000000001",b="000000000000000000000002",c="000000000000000000000003";
const base={pedidos:[],huevos:[],pollos:[],otros:[],observaciones:""};
const fallo=(fn)=>assert.throws(fn,e=>e.estado===400);
test("salida mixta preserva IDs, kilos, piezas, huevos y cantidad",()=>{
  const d=normalizarSalida({...base,pedidos:[{id:a,version:0,articulos:[{articuloId:b,cantidad:2}]}],huevos:[{grupoId:b,unidades:45}],pollos:[{loteId:c,detalles:[{productoId:a,pesoKg:3.22,cantidadPresentaciones:2}]}],otros:[{productoId:b,cantidad:4,origenId:c}]});
  assert.equal(d.pedidos[0].articulos[0].cantidad,2);
  assert.equal(d.huevos[0].unidades,45);
  assert.equal(d.pollos[0].detalles[0].pesoKg,3.22);
  assert.equal(d.otros[0].origenId,c);
});
test("rechaza envíos vacíos, cantidades negativas y huevos no válidos",()=>{
  fallo(()=>normalizarSalida(base));
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:-1}]}));
  fallo(()=>normalizarSalida({...base,huevos:[{grupoId:b,unidades:14}]}));
  fallo(()=>normalizarSalida({...base,pollos:[{loteId:c,detalles:[{productoId:a,pesoKg:1.1234}]}]}));
});
test("no duplica un pedido, producto, grupo, lote u origen de traslado",()=>{
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1},{productoId:a,cantidad:2}]}));
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1,origenId:c},{productoId:b,cantidad:2,origenId:c}]}));
  fallo(()=>normalizarSalida({...base,huevos:[{grupoId:a,unidades:15},{grupoId:a,unidades:30}]}));
  fallo(()=>normalizarSalida({...base,pedidos:[{id:a,version:0,articulos:[]}]}));
});
test("recepción exige exactamente todos los identificadores, sin omisiones ni repeticiones",()=>{
  const esperados=[{id:a},{id:b}];
  assert.equal(mapaExacto([{id:b,revisado:true},{id:a,revisado:true}],esperados).size,2);
  fallo(()=>mapaExacto([{id:a}],esperados));
  fallo(()=>mapaExacto([{id:a},{id:a}],esperados));
  fallo(()=>mapaExacto([{id:a},{id:c}],esperados));
});
test("los modelos conservan el vínculo del envío en su esquema",()=>{
  for(const Modelo of [Entrada,Salida,EnvioPedido,EnvioLote,MovimientoHuevos,DocumentoInventario]){
    assert.ok(Modelo.schema.path("envioUnificadoId"),Modelo.modelName);
  }
  assert.equal(typeof ENVIO_UNIFICADO,"symbol");
  const documento=new EnvioUnificado({_id:a,fecha:new Date(),numero:"SAL-T-TEST",huella:"abc",enviadoPor:b,nombreEnvio:"Prueba"});
  assert.equal(documento.estado,"EN_TRANSITO");
  assert.equal(documento.validateSync(),undefined);
});
