#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ${GITHUB_ACTIONS:-} != true || $(uname -s) != Darwin ]]; then
	echo "Usage on GitHub Actions macOS: $0 NIX_OUTPUT EVIDENCE_DIRECTORY" >&2
	exit 1
fi

mkdir -p "$2"
evidence=$(cd "$2" && pwd -P)
{
	app=$(cd "$1/Applications" && pwd -P)/Fury.app
	printf 'app=%s\n' "$app"
	codesign --verify --deep --strict --verbose=2 "$app"
	gatekeeper_status=$(LC_ALL=C /usr/sbin/spctl --status)
	printf '%s\n' "$gatekeeper_status"
	if [[ "$gatekeeper_status" != 'assessments enabled' ]]; then
		echo 'Gatekeeper assessments must be enabled' >&2
		exit 1
	fi
	assessment=$(LC_ALL=C /usr/sbin/spctl --assess --type execute --verbose=4 "$app" 2>&1) || {
		printf '%s\n' "$assessment"
		exit 1
	}
	printf '%s\n' "$assessment"
	if ! grep -Fxq "$app: accepted" <<<"$assessment"; then
		echo 'Gatekeeper assessment did not explicitly accept Fury' >&2
		exit 1
	fi
	xcrun stapler validate "$app"

	xcrun swift - "$app" "$evidence/fury-window.png" <<'SWIFT'
import AppKit
import CoreGraphics

@MainActor
func checkWindow() async throws {
    let url = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
    let screenshot = CommandLine.arguments[2]
    guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier,
          let executable = bundle.executableURL?.resolvingSymlinksInPath(),
          let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String else {
        throw Failure("Could not read Fury bundle metadata at \(url.path)")
    }
    print("version=\(version) bundle=\(id) executable=\(executable.path)")
    guard CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) != nil else {
        throw Failure("WindowServer is unavailable in this runner session")
    }
    guard NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty else {
        throw Failure("Fury is already running")
    }

    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.promptsUserIfNeeded = false
    let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    let pid = app.processIdentifier
    guard app.bundleURL?.resolvingSymlinksInPath().path == url.path,
          app.executableURL?.resolvingSymlinksInPath().path == executable.path else {
        throw Failure("Unexpected application at PID \(pid): \(app.bundleURL?.path ?? "unknown")")
    }
    defer { if !app.isTerminated { _ = app.forceTerminate() } }
    print("launchedPID=\(pid)")

    let deadline = ContinuousClock.now + .seconds(45)
    while ContinuousClock.now < deadline && !app.isTerminated {
        try await Task.sleep(for: .milliseconds(250))
        guard app.isFinishedLaunching else { continue }
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        for window in windows {
            guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
                  window[kCGWindowLayer as String] as? Int == 0,
                  let bounds = window[kCGWindowBounds as String] as? [String: Double],
                  let width = bounds["Width"], let height = bounds["Height"],
                  width > 0, height > 0,
                  let id = window[kCGWindowNumber as String] as? CGWindowID else { continue }

            print("onScreenWindowID=\(id) width=\(width) height=\(height)")
            let capture = Process()
            capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            capture.arguments = ["-x", "-l", String(id), screenshot]
            try capture.run()
            capture.waitUntilExit()
            guard capture.terminationStatus == 0, NSImage(contentsOfFile: screenshot)?.isValid == true else {
                throw Failure("screencapture failed for window \(id) (status \(capture.terminationStatus), screen recording access \(CGPreflightScreenCaptureAccess()))")
            }
            print("capturedWindow=\(screenshot)")
            return
        }
    }
    throw Failure("Fury PID \(pid) did not show a window (terminated: \(app.isTerminated))")
}

struct Failure: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

do {
    try await checkWindow()
} catch {
    let message = (error as? Failure)?.message ?? error.localizedDescription
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(EXIT_FAILURE)
}
SWIFT
} 2>&1 | tee "$evidence/check.log"
