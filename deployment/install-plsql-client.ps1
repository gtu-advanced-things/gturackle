# Classroom patch: isolated, vendor-sourced 14.0.6 executable and OCI 19.33.
# Keeps installed versions and backs up edited preferences and shortcuts.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$tools=Join-Path $env:ProgramFiles 'Room310 Classroom Tools'
$setup=Join-Path $tools 'Setup'
New-Item -ItemType Directory -Force $setup|Out-Null
$log=Join-Path $setup 'gturackle-plsql-client.log'
$marker=Join-Path $setup 'gturackle-plsql-client-20261209.json'
function Log($text){Add-Content $log ((Get-Date -Format s)+' '+$text)}
try {
 $settings=Get-Content (Join-Path $env:ProgramFiles 'Student Remote Control\settings.json') -Raw|ConvertFrom-Json
 $base='https://10.9.3.71:443'
 $ca=Join-Path $setup 'gturackle-download-ca.crt'
 [IO.File]::WriteAllBytes($ca,[Convert]::FromBase64String('LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUJwRENDQVVxZ0F3SUJBZ0lSQVBIbTk4R1FndGhYY3JHWE5EQlVLNEF3Q2dZSUtvWkl6ajBFQXdJd01ERXUKTUN3R0ExVUVBeE1sUTJGa1pIa2dURzlqWVd3Z1FYVjBhRzl5YVhSNUlDMGdNakF5TmlCRlEwTWdVbTl2ZERBZQpGdzB5TmpFd01qUXdOVEE0TWpGYUZ3MHpOakE1TURFd05UQTRNakZhTURBeExqQXNCZ05WQkFNVEpVTmhaR1I1CklFeHZZMkZzSUVGMWRHaHZjbWwwZVNBdElESXdNallnUlVORElGSnZiM1F3V1RBVEJnY3Foa2pPUFFJQkJnZ3EKaGtqT1BRTUJCd05DQUFRYzVnaUU5K3o1elg5anE5emNQSmx2NWtoQUxFdXhHUmNIZ3BpY1dSZmRPdmxpd2xtOQpvZkVBclJqWjViMkRrSFpnMTRkSHNqd2xlMWFuT3ZlL3JmUnFvMFV3UXpBT0JnTlZIUThCQWY4RUJBTUNBUVl3CkVnWURWUjBUQVFIL0JBZ3dCZ0VCL3dJQkFUQWRCZ05WSFE0RUZnUVVnNXY1SXh6MC8weFFHdzhTZ0pzRlE0MzcKbmljd0NnWUlLb1pJemowRUF3SURTQUF3UlFJaEFPK252THYrcVR2bXNOTytNeUZNak5nS2EwS0JIdWdZWjJ0cQpwZldtTHZaNEFpQXJzUEc4a0tyT2FFYzJOL1lUcm54clQ3dzk3UUZsZ29uMkphZVJkMldJYnc9PQotLS0tLUVORCBDRVJUSUZJQ0FURS0tLS0tCg=='))
 # Private curl configurations inherit the agent's restricted storage and are
 # explicitly limited to SYSTEM and local Administrators.
 $private=Join-Path $env:ProgramFiles 'Student Remote Control\gturackle-download'
 New-Item -ItemType Directory -Force $private|Out-Null
 $acl=New-Object Security.AccessControl.DirectorySecurity
 $acl.SetAccessRuleProtection($true,$false)
 foreach($sidText in @('S-1-5-18','S-1-5-32-544')){
  $sid=New-Object Security.Principal.SecurityIdentifier($sidText)
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $acl.AddAccessRule($rule)
 }
 Set-Acl -LiteralPath $private -AclObject $acl
 Get-ChildItem $private -Filter 'gturackle-*.cfg' -File|Remove-Item -Force
 $systemCurl=Join-Path $env:SystemRoot 'System32\curl.exe'
 $versionText=(& $systemCurl --version|Select-Object -First 1)
 $systemCurlVersion=[Version]([regex]::Match($versionText,'curl ([0-9.]+)').Groups[1].Value)
 $script:downloadCurl=$systemCurl
 function Download($name,$hash,$publicUrl=''){
  $dest=Join-Path $setup $name
  if((Test-Path $dest) -and (Get-FileHash $dest -Algorithm SHA256).Hash -eq $hash){return $dest}
  # Keep the shared key out of argv; remove its restricted temporary config.
  $url=if($publicUrl){$publicUrl}else{$base+'/files/gturackle-client/'+$name}
  $options=@('silent','show-error','fail','location','max-time = 120',('url = "'+$url+'"'),('output = "'+$dest.Replace('\','\\')+'"'))
  if($script:downloadCurl -eq $systemCurl -and $systemCurlVersion -ge [Version]'7.70.0'){$options+='ssl-revoke-best-effort'}
  if(-not $publicUrl){$options+=@(('cacert = "'+$ca.Replace('\','\\')+'"'),('header = "X-Key: '+$settings.key+'"'),('header = "X-Client-ID: '+$settings.client_id+'"'))}
  $cfgFile=Join-Path $private ('gturackle-'+[Guid]::NewGuid().ToString('N')+'.cfg')
  [IO.File]::WriteAllText($cfgFile,($options -join "`n"),(New-Object Text.UTF8Encoding($false)))
  $p=$null
  try {
   $pi=New-Object Diagnostics.ProcessStartInfo
   $pi.FileName=$script:downloadCurl
   $pi.Arguments='-q --config "'+$cfgFile+'"';$pi.UseShellExecute=$false;$pi.CreateNoWindow=$true
   $pi.RedirectStandardOutput=$true;$pi.RedirectStandardError=$true
   $p=[Diagnostics.Process]::Start($pi)
   $stdout=$p.StandardOutput.ReadToEndAsync();$stderr=$p.StandardError.ReadToEndAsync()
   if(-not $p.WaitForExit(130000)){$p.Kill();throw ('Download timed out: '+$name)}
   if($p.ExitCode -ne 0){throw ('Download failed: '+$name+' '+$stderr.GetAwaiter().GetResult())}
  } finally {if($p){$p.Dispose()};Remove-Item -LiteralPath $cfgFile -Force -ErrorAction SilentlyContinue}
  if((Get-FileHash $dest -Algorithm SHA256).Hash -ne $hash){throw ('Checksum mismatch: '+$name)}
  return $dest
 }
 if($systemCurlVersion.Major -lt 8){
  # Older Windows curl versions mishandle certificates with IP address SANs.
  # Bootstrap a pinned official build over its public, DNS-named HTTPS origin.
  $curlZip=Download 'curl823.zip' '95e9a72971c5e84ddf601884abdcc05e7eb6c2507100133283aa79e83c8cb610' 'https://curl.se/windows/dl-8.23.0_11/curl-8.23.0_11-win64-mingw.zip'
  $curlRoot=Join-Path $setup 'curl-8.23'
  $newCurl=Join-Path $curlRoot 'curl-8.23.0_11-win64-mingw\bin\curl.exe'
  if(-not(Test-Path $newCurl)){Expand-Archive -LiteralPath $curlZip -DestinationPath $curlRoot -Force}
  $script:downloadCurl=$newCurl
 }
 $app=Join-Path $tools 'PLSQL Developer 14.0.6'
 $client=Join-Path $tools 'Oracle Instant Client 19.33'
 $exe=Join-Path $app 'plsqldev.exe'
 $oci=Join-Path $client 'instantclient_19_33\oci.dll'
 $plsqlHash='05e55cfed02604dfe8839c1468255dc5e538a362c3befd27df5c7c7403971be2'
 if(-not(Test-Path $exe) -or (Get-FileHash $exe -Algorithm SHA256).Hash -ne $plsqlHash){
  Log 'Extracting PL/SQL Developer 14.0.6'
  $zip=Download 'plsql1406.zip' 'f99b66f51e1e2fea50ecc656f7ac06362512ef7fc37ca679c049c40f54876100'
  Expand-Archive -LiteralPath $zip -DestinationPath $app -Force
 }
 if((Get-FileHash $exe -Algorithm SHA256).Hash -ne $plsqlHash){throw 'PL/SQL executable checksum differs'}
 if(-not(Test-Path $oci)){
  Log 'Extracting Oracle Instant Client 19.33'
  $zip=Download 'oracle1933.zip' '974526fbfd74b21b4adfdfee4d3c103c3f0e89e09ff366fb7f44affac0d59323'
  Expand-Archive -LiteralPath $zip -DestinationPath $client -Force
 }
 $ociDir=Split-Path $oci
 $tnsDir=Join-Path $ociDir 'network\admin';New-Item -ItemType Directory -Force $tnsDir|Out-Null
 $description='(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=10.9.3.71)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=STUDENTDB)))'
 $tns=(@('STUDENTDB','ORCLPDB1','ORCL','10.9.3.71')|ForEach-Object {$_+' = '+$description}) -join "`r`n"
 [IO.File]::WriteAllText((Join-Path $tnsDir 'tnsnames.ora'),$tns,[Text.Encoding]::ASCII)
 $defaults=Join-Path $app 'Preferences\Default';New-Item -ItemType Directory -Force $defaults|Out-Null
 $pref="ID=PL/SQL Developer Preference File`r`n`r`n[General]`r`nName=Classroom Default`r`nEnabled=True`r`nOrder=0`r`nRules=`r`n`r`n[Preferences]`r`nSessionMode=1`r`nOCI7Only=False`r`nUnicodeEnabled=True`r`nOCIFile=$oci`r`nAllowMultipleConnections=True`r`n"
 [IO.File]::WriteAllText((Join-Path $defaults 'default.ini'),$pref,[Text.Encoding]::ASCII)
 Add-Type @'
using System;using System.Runtime.InteropServices;
public static class GtuPlsqlIni {
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 public static extern bool WritePrivateProfileString(string section,string key,string value,string path);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 public static extern IntPtr LoadLibraryEx(string path,IntPtr file,uint flags);
 [DllImport("kernel32.dll",CharSet=CharSet.Ansi)]
 public static extern IntPtr GetProcAddress(IntPtr library,string name);
 [DllImport("kernel32.dll")]public static extern bool FreeLibrary(IntPtr library);
}
'@
 $library=[GtuPlsqlIni]::LoadLibraryEx($oci,[IntPtr]::Zero,8)
 if($library -eq [IntPtr]::Zero){throw ('OCI load failed: '+[Runtime.InteropServices.Marshal]::GetLastWin32Error())}
 try{if([GtuPlsqlIni]::GetProcAddress($library,'OCIEnvNlsCreate') -eq [IntPtr]::Zero){throw 'OCI Unicode entry point missing'}}finally{[void][GtuPlsqlIni]::FreeLibrary($library)}
 $changed=@();$desktops=@([Environment]::GetFolderPath('CommonDesktopDirectory'),[Environment]::GetFolderPath('CommonPrograms'))
 foreach($profile in @(Get-CimInstance Win32_UserProfile | Where-Object {-not $_.Special -and (Test-Path $_.LocalPath)})){
  $desktops+=Join-Path $profile.LocalPath 'Desktop'
  $desktops+=Join-Path $profile.LocalPath 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs'
  foreach($folder in @('PLSQL Developer 14','PLSQL Developer')){
   $prefs=Join-Path $profile.LocalPath ('AppData\Roaming\'+$folder+'\Preferences')
   if(-not(Test-Path $prefs)){continue}
   foreach($file in @(Get-ChildItem $prefs -Filter default.ini -File -Recurse -ErrorAction SilentlyContinue)){
    $backup=$file.FullName+'.before-gturackle-20261209'
    if(-not(Test-Path $backup)){Copy-Item -LiteralPath $file.FullName -Destination $backup}
    foreach($entry in @(@('SessionMode','1'),@('OCI7Only','False'),@('UnicodeEnabled','True'),@('OCIFile',$oci),@('AllowMultipleConnections','True'))){
     if(-not [GtuPlsqlIni]::WritePrivateProfileString('Preferences',$entry[0],$entry[1],$file.FullName)){throw ('Cannot update preference '+$file.FullName)}
    }
    $changed+=$file.FullName
   }
  }
 }
 $launcher=Join-Path $app 'Classroom PLSQL.cmd'
 $command="@echo off`r`nset `"PATH=$ociDir;%PATH%`"`r`nset `"TNS_ADMIN=$tnsDir`"`r`nset `"ORACLE_HOME=`"`r`nstart `"`" `"$exe`" SessionMode=DUAL ocidll=`"$oci`" defaultprefpath=`"$defaults`" %*`r`n"
 [IO.File]::WriteAllText($launcher,$command,[Text.Encoding]::ASCII)
 $shell=New-Object -ComObject WScript.Shell;$links=@()
 foreach($desktop in $desktops|Select-Object -Unique){
  if(-not(Test-Path $desktop)){continue}
  foreach($file in @(Get-ChildItem $desktop -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue)){
   $link=$shell.CreateShortcut($file.FullName)
   $direct=[IO.Path]::GetFileName($link.TargetPath) -ieq 'plsqldev.exe'
   $advertised=$file.BaseName -match '^PLSQL Developer(?:\s+14(?:\.[0-9]+)*)?(?:\s*\((?:32|64)\s*bit\))?$'
   if(-not $direct -and -not $advertised){continue}
   if($direct -and (Test-Path $link.TargetPath)){
    $v=(Get-Item $link.TargetPath).VersionInfo
    if($v.FileMajorPart -gt 14 -or ($v.FileMajorPart -eq 14 -and ($v.FileMinorPart -gt 0 -or $v.FileBuildPart -gt 6))){continue}
   }
   $backup=$file.FullName+'.before-gturackle-20261209'
   if(-not(Test-Path $backup)){Copy-Item -LiteralPath $file.FullName -Destination $backup}
   $link.TargetPath=Join-Path $env:SystemRoot 'System32\cmd.exe';$link.Arguments='/d /c ""'+$launcher+'""';$link.WorkingDirectory=$app;$link.IconLocation=$exe+',0';$link.WindowStyle=7;$link.Save();$links+=$file.FullName
  }
 }
 $public=Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'PLSQL Developer Classroom.lnk'
 $link=$shell.CreateShortcut($public);$link.TargetPath=Join-Path $env:SystemRoot 'System32\cmd.exe';$link.Arguments='/d /c ""'+$launcher+'""';$link.WorkingDirectory=$app;$link.IconLocation=$exe+',0';$link.WindowStyle=7;$link.Save();$links+=$public
 $tcp=New-Object Net.Sockets.TcpClient
 try {$pending=$tcp.BeginConnect('10.9.3.71',1521,$null,$null);if(-not $pending.AsyncWaitHandle.WaitOne(5000)){throw 'Classroom database port unavailable'};$tcp.EndConnect($pending)} finally {$tcp.Dispose()}
 $exeInfo=Get-Item $exe;$ociInfo=Get-Item $oci
 @{revision=4;version='14.0.6';exe=$exe;oci=$oci;exe_sha256=$plsqlHash;exe_length=$exeInfo.Length;exe_stamp=([string]$exeInfo.LastWriteTimeUtc.Ticks);oci_length=$ociInfo.Length;oci_stamp=([string]$ociInfo.LastWriteTimeUtc.Ticks);preferences=$changed;shortcuts=$links;endpoint='10.9.3.71:1521/STUDENTDB';finished=(Get-Date -Format s)}|ConvertTo-Json -Depth 4|Set-Content $marker
 Log 'PASS: client files, profiles, shortcuts and LAN endpoint verified'
} catch {
 Log ('ERROR: '+$_.Exception.Message)
 throw
}
