import { execFile } from 'node:child_process'
// 本机所有进程的命令行，一行一个；读不到返回 undefined（按“仍在运行”处理）。
export function processCommandLines():Promise<string|undefined>{
  const [file,args]=process.platform==='win32'?['powershell.exe',['-NoProfile','-NonInteractive','-Command','Get-CimInstance Win32_Process | ForEach-Object CommandLine']]:['ps',['-axo','command']]
  return new Promise(resolve=>execFile(file,args as string[],{windowsHide:true,maxBuffer:64*1024*1024,timeout:30000},(error,stdout)=>resolve(error?undefined:stdout)))
}
