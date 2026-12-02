// Nest stores @Post/@Get route metadata on the method function. Runtime
// adapters must retain it when replacing a reviewed controller method.
export function preserveMethodMetadata(original,replacement) {
  for(const key of Reflect.getOwnMetadataKeys?.(original)??[]) Reflect.defineMetadata(key,Reflect.getOwnMetadata(key,original),replacement);
  return replacement;
}
