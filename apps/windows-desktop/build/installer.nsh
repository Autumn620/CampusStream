; CampusStream NSIS Installer & Uninstaller Custom Hooks
; Scopes Windows Firewall inbound permissions to RFC1918 + loopback only (never Any/WAN).

!macro customInstall
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream HTTPS (Private LAN)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Media UDP (Private LAN)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Host TCP 48443"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Host UDP 48444"'
  Pop $0
  Pop $1

  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="CampusStream HTTPS (Private LAN)" dir=in action=allow protocol=TCP localport=48443 program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" profile=private,public remoteip=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8 enable=yes'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="CampusStream Media UDP (Private LAN)" dir=in action=allow protocol=UDP localport=48444 program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" profile=private,public remoteip=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8 enable=yes'
  Pop $0
  Pop $1
!macroend

!macro customUnInstall
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream HTTPS (Private LAN)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Media UDP (Private LAN)"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Host TCP 48443"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="CampusStream Host UDP 48444"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\schtasks.exe" /Delete /TN "CampusStreamAutoStart" /F'
  Pop $0
  Pop $1
!macroend
