//go:build windows

package main

import (
	"errors"
	"fmt"
	"strconv"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	ntdll                         = windows.NewLazySystemDLL("ntdll.dll")
	procNtQueryInformationProcess = ntdll.NewProc("NtQueryInformationProcess")
)

func listProcesses() ([]process, error) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("CreateToolhelp32Snapshot: %w", err)
	}
	defer windows.CloseHandle(snap)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	if err := windows.Process32First(snap, &entry); err != nil {
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			return nil, nil
		}
		return nil, fmt.Errorf("Process32First: %w", err)
	}
	var processes []process
	for {
		start, cmd := readProcessDetails(entry.ProcessID)
		processes = append(processes, process{
			pid: int(entry.ProcessID), ppid: int(entry.ParentProcessID),
			exe: windows.UTF16ToString(entry.ExeFile[:]), start: start, cmd: cmd,
		})
		if err := windows.Process32Next(snap, &entry); err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				break
			}
			return nil, fmt.Errorf("Process32Next: %w", err)
		}
	}
	return processes, nil
}

func readProcessDetails(pid uint32) (string, string) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_VM_READ, false, pid)
	if err != nil {
		return "", ""
	}
	defer windows.CloseHandle(h)
	start := ""
	var creation, exit, kernel, user windows.Filetime
	if windows.GetProcessTimes(h, &creation, &exit, &kernel, &user) == nil {
		start = strconv.FormatInt(creation.Nanoseconds(), 10)
	}
	return start, readCommandLine(h)
}

func readCommandLine(h windows.Handle) string {
	var info struct{ exitStatus, peb, affinity, basePrio, pid, ppid uintptr }
	var returned uint32
	if status, _, _ := procNtQueryInformationProcess.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), uintptr(unsafe.Pointer(&returned))); status != 0 || info.peb == 0 {
		return ""
	}
	paramsOff, cmdOff := uintptr(0x20), uintptr(0x70)
	var wow64 bool
	if windows.IsWow64Process(h, &wow64) == nil && wow64 {
		paramsOff, cmdOff = 0x10, 0x40
	}
	var params uintptr
	if !readMemory(h, info.peb+paramsOff, unsafe.Pointer(&params), unsafe.Sizeof(params)) || params == 0 {
		return ""
	}
	var cmdLine struct {
		length, maxLen uint16
		buffer         uintptr
	}
	if !readMemory(h, params+cmdOff, unsafe.Pointer(&cmdLine), unsafe.Sizeof(cmdLine)) || cmdLine.length < 2 || cmdLine.buffer == 0 {
		return ""
	}
	buf := make([]uint16, int(cmdLine.length)/2)
	if !readMemory(h, cmdLine.buffer, unsafe.Pointer(&buf[0]), uintptr(len(buf))*2) {
		return ""
	}
	return windows.UTF16ToString(buf)
}

func readMemory(h windows.Handle, addr uintptr, out unsafe.Pointer, size uintptr) bool {
	var read uintptr
	return size > 0 && windows.ReadProcessMemory(h, addr, (*byte)(out), size, &read) == nil && read == size
}
