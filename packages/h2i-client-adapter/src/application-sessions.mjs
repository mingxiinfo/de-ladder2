/** These collections contain only windows and non-persistent sessions created by Connect. */
export async function clearOwnedApplicationSessions(windows,sessions){
  let failed=false;
  for(const child of [...windows]){try{if(!child.isDestroyed())child.destroy();windows.delete(child);}catch{failed=true;}}
  for(const [key,session] of [...sessions]){
    let sessionFailed=false;
    // A retired partition cannot issue new requests, including after a partial cleanup.
    try{session.webRequest.onBeforeRequest((_request,callback)=>callback({cancel:true}));session.setCertificateVerifyProc(null);}catch{sessionFailed=true;}
    for(const method of ['closeAllConnections','clearStorageData','clearCache','clearAuthCache']){
      try{await session[method]();}catch{sessionFailed=true;}
    }
    if(sessionFailed)failed=true;else sessions.delete(key);
  }
  if(failed)throw Object.assign(new Error('应用会话清理尚未完成，请重试操作。'),{code:'APPLICATION_SESSION_CLEANUP_FAILED'});
}
