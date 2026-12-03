import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
export async function archiveDirectory(dir:string):Promise<string> {
  const python=process.platform==='win32'?'python':'python3';
  const program=[
    'import base64, io, pathlib, sys, zipfile',
    'root = pathlib.Path(sys.argv[1])',
    'result = io.BytesIO()',
    'with zipfile.ZipFile(result, "w", zipfile.ZIP_DEFLATED) as archive:',
    '    for path in sorted(root.rglob("*")):',
    '        if path.is_file(): archive.write(path, path.relative_to(root).as_posix())',
    'print(base64.b64encode(result.getvalue()).decode("ascii"))',
  ].join('\n');
  const {stdout}=await promisify(execFile)(python,['-I','-c',program,dir],{maxBuffer:16*1024*1024});
  return stdout.trim();
}
