import Foundation

@MainActor
protocol TerminalTarget: AnyObject {
    func type(_ text: String)
    func key(_ code: String)
    func mod(_ code: String)
    func herdr(_ code: String)
    func closeTab()
    func font(_ delta: Int)
    func keyboard()
    func paste(text: String)
    func pasteImage(data: Data, type: String)
}

extension WebStore: TerminalTarget {
    func type(_ text: String) { termType(text) }
    func key(_ code: String) { termKey(code) }
    func mod(_ code: String) { termMod(code) }
    func herdr(_ code: String) { termHerdr(code) }
    func closeTab() { termCloseTab() }
    func font(_ delta: Int) { termFont(delta); readTerminalFont() }
    func keyboard() { model?.termTyping.toggle() }
    func paste(text: String) { termPaste(text: text) }
    func pasteImage(data: Data, type: String) { termPasteImage(data: data, type: type) }
}

extension AppModel {
    var mosh: MoshTerminalController { web.mosh }
    var terminalTarget: any TerminalTarget { mosh.state == .mosh ? mosh : web }
    var terminalModifiers: (ctrl: Int, alt: Int) { mosh.state == .mosh ? mosh.modifiers : termMods }
    var terminalIsTyping: Bool { mosh.state == .mosh ? mosh.isTyping : termTyping }

    func updateTerminalConnection() {
        guard !isDemo, !terminalKeysFixture else { return }
        if mosh.connectionMethod == .web { mosh.close(); return }
        guard phase == .ready, mode == .terminal, current != nil, let api else { return }
        mosh.start(api: api, project: currentProjectId)
    }
}
