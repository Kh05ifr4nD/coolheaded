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

	xcrun swift - "$app" "$evidence/fury-failure.png" "$(dirname "$0")/../pin.json" <<'SWIFT'
import AppKit
import ApplicationServices
import CoreGraphics

struct Release: Decodable {
    let version: String
}

struct AXNode {
    let element: AXUIElement
    let depth: Int
    let role: String
    let names: [String]

    func matches(_ name: String, roles: Set<String>) -> Bool {
        roles.contains(role) && names.contains(name)
    }
}

func readAXTree(_ root: AXUIElement, until deadline: ContinuousClock.Instant) -> [AXNode] {
    let attributes = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXChildrenAttribute]
    let maxNodes = 256
    var pending = [(element: root, depth: 0)]
    var nodes: [AXNode] = []
    while nodes.count < pending.count && ContinuousClock.now < deadline {
        let (element, depth) = pending[nodes.count]
        var result: CFArray?
        let status = AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &result)
        guard status == .success, let values = result as? [Any], values.count == attributes.count else {
            nodes.append(AXNode(element: element, depth: depth, role: "AX read error \(status.rawValue)", names: []))
            continue
        }
        let role = values[0] as? String ?? "unknown role"
        let names = values[1...3].compactMap { $0 as? String }.filter { !$0.isEmpty }
        nodes.append(AXNode(element: element, depth: depth, role: role, names: names))
        if role != kAXMenuBarRole, let children = values[4] as? [AXUIElement] {
            pending.append(contentsOf: children.prefix(maxNodes - pending.count).map { ($0, depth + 1) })
        }
    }
    return nodes
}

func press(_ control: AXNode, named name: String) throws {
    let status = AXUIElementPerformAction(control.element, kAXPressAction as CFString)
    guard status == .success else { throw Failure("AXPress failed for \(name) (AX error \(status.rawValue))") }
    print("AXPress=\(name) role=\(control.role)")
}

func captureFailureWindow(pid: pid_t, at path: String) {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    let window = windows.first { window in
        guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
              window[kCGWindowLayer as String] as? Int == 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Double] else { return false }
        return (bounds["Width"] ?? 0) > 0 && (bounds["Height"] ?? 0) > 0
    }
    guard let id = window?[kCGWindowNumber as String] as? CGWindowID else {
        print("No on-screen Fury window available for failure screenshot")
        return
    }
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-l", String(id), path]
    do {
        try capture.run()
        capture.waitUntilExit()
        print("screencapture windowID=\(id) status=\(capture.terminationStatus) path=\(path)")
    } catch {
        print("screencapture failed for window \(id): \(error.localizedDescription)")
    }
}

@MainActor
func checkWindow() async throws {
    let url = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
    let screenshot = CommandLine.arguments[2]
    guard let bundle = Bundle(url: url), let id = bundle.bundleIdentifier,
          let executable = bundle.executableURL?.resolvingSymlinksInPath(),
          let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String else {
        throw Failure("Could not read Fury bundle metadata at \(url.path)")
    }
    let pin = URL(fileURLWithPath: CommandLine.arguments[3])
    let release = try JSONDecoder().decode(Release.self, from: Data(contentsOf: pin))
    guard version == release.version else {
        throw Failure("Fury bundle version \(version) differs from pinned version \(release.version)")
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
    configuration.arguments = ["-AppleLanguages", "(en)"]
    let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    defer { if !app.isTerminated { _ = app.forceTerminate() } }
    let pid = app.processIdentifier
    guard app.bundleURL?.resolvingSymlinksInPath().path == url.path,
          app.executableURL?.resolvingSymlinksInPath().path == executable.path else {
        throw Failure("Unexpected application at PID \(pid): \(app.bundleURL?.path ?? "unknown")")
    }
    print("launchedPID=\(pid)")

    let deadline = ContinuousClock.now + .seconds(45)
    let root = AXUIElementCreateApplication(pid)
    var tree: [AXNode] = []
    func waitFor(_ target: String, find: ([AXNode]) -> AXNode?) async throws -> AXNode {
        while ContinuousClock.now < deadline && !app.isTerminated {
            if app.isFinishedLaunching {
                tree = readAXTree(root, until: deadline)
                if let node = find(tree), !app.isTerminated, ContinuousClock.now < deadline { return node }
            }
            try await Task.sleep(for: .milliseconds(250))
        }
        throw Failure("Fury PID \(pid): could not find \(target) (terminated: \(app.isTerminated))")
    }

    do {
        let trusted = AXIsProcessTrusted()
        print("AXIsProcessTrusted=\(trusted)")
        guard trusted else { throw Failure("Fury GUI check requires macOS Accessibility access") }
        let timeout = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2)
        guard timeout == .success else { throw Failure("Could not set AX timeout (AX error \(timeout.rawValue))") }

        let settings = try await waitFor("New profile and Settings buttons") { nodes in
            guard nodes.contains(where: { $0.matches("New profile", roles: [kAXButtonRole]) }) else { return nil }
            return nodes.first { $0.matches("Settings", roles: [kAXButtonRole]) }
        }
        print("AXFound=New profile")
        try press(settings, named: "Settings")
        let about = try await waitFor("About tab") { nodes in
            nodes.first { $0.matches("About", roles: [kAXRadioButtonRole, kAXButtonRole, "AXTab"]) }
        }
        try press(about, named: "About")
        _ = try await waitFor("About version \(version) and Check for updates button") { nodes in
            guard nodes.contains(where: { $0.matches("Check for updates", roles: [kAXButtonRole]) }) else { return nil }
            return nodes.first { $0.matches(version, roles: [kAXStaticTextRole]) }
        }
        print("AXAboutVersion=\(version) matchesBundleVersion=true")
    } catch {
        print("Fury AX tree (\(tree.count) nodes)")
        for node in tree {
            let indent = String(repeating: "  ", count: node.depth)
            print("\(indent)\(node.role) \(node.names.map { String($0.prefix(160)) })")
        }
        captureFailureWindow(pid: pid, at: screenshot)
        throw error
    }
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
