param([ValidateSet('project','html','files')][string]$Mode)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$selected = @()
try {
    $folder = $Mode -eq 'project'
    if (!$folder) {
        $choice = [System.Windows.Forms.MessageBox]::Show($owner, "Choose files? Select No to choose a folder.", "Piko", 'YesNoCancel')
        if ($choice -eq 'Cancel') { Write-Output '[]'; return }
        $folder = $choice -eq 'No'
    }
    if ($folder) {
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        $dialog.ShowNewFolderButton = $false
        if ($dialog.ShowDialog($owner) -eq 'OK') { $selected = @($dialog.SelectedPath) }
    } else {
        $dialog = New-Object System.Windows.Forms.OpenFileDialog
        $dialog.Multiselect = $Mode -eq 'files'
        if ($Mode -eq 'html') { $dialog.Filter = 'HTML or ZIP|*.html;*.htm;*.zip' }
        if ($dialog.ShowDialog($owner) -eq 'OK') { $selected = @($dialog.FileNames) }
    }
    ConvertTo-Json -Compress -InputObject $selected
} finally { if ($dialog) { $dialog.Dispose() }; $owner.Dispose() }
