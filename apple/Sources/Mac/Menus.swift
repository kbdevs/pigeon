import AppKit

/// The menu bar. Every command is one the website has too. The words after `run:` are the names it gives them, and one letter is its key.
@MainActor
enum Menus {
    static func bar(target: PigeonApp) -> NSMenu {
        func run(_ title: String, _ command: String, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: #selector(PigeonApp.command(_:)), keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            item.target = target
            item.representedObject = command
            return item
        }
        /// Goes to whatever has the keyboard, which is usually the page.
        func system(_ title: String, _ action: String, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: Selector((action)), keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            return item
        }
        let window = NSMenuItem(title: "Pigeon", action: #selector(PigeonApp.showWindow(_:)), keyEquivalent: "0")
        window.target = target
        let line = NSMenuItem.separator

        let menus: [(String, [NSMenuItem])] = [
            ("Pigeon", [
                system("About Pigeon", "orderFrontStandardAboutPanel:"), line(),
                run("Settings…", "settings", ","), line(),
                system("Hide Pigeon", "hide:", "h"), system("Hide Others", "hideOtherApplications:", "h", [.command, .option]), system("Show All", "unhideAllApplications:"), line(),
                system("Quit Pigeon", "terminate:", "q"),
            ]),
            ("File", [run("New Message", "c", "n"), line(), system("Close Window", "performClose:", "w")]),
            ("Edit", [
                system("Undo", "undo:", "z"), system("Redo", "redo:", "z", [.command, .shift]), line(),
                system("Cut", "cut:", "x"), system("Copy", "copy:", "c"), system("Paste", "paste:", "v"),
                system("Paste and Match Style", "pasteAsPlainText:", "v", [.command, .option, .shift]), system("Select All", "selectAll:", "a"), line(),
                run("Search Mail", "/", "f"), line(),
                system("Check Spelling While Typing", "toggleContinuousSpellChecking:"),
            ]),
            ("View", [
                run("Bigger Text", "bigger", "+"), run("Smaller Text", "smaller", "-"), run("Normal Text Size", "normal"), line(),
                system("Enter Full Screen", "toggleFullScreen:", "f", [.command, .control]),
            ]),
            ("Mailbox", [
                run("Check Mail", "check", "n", [.command, .shift]), line(),
                run("Inbox", "inbox", "1"), run("Starred", "starred", "2"), run("Drafts", "drafts", "3"), run("Tracked", "tracked", "4"),
            ]),
            ("Message", [
                run("Reply", "r", "r"), run("Reply All", "a", "r", [.command, .shift]), run("Forward", "f", "f", [.command, .shift]), run("Draft with AI", "d", "j"), line(),
                run("Archive", "e", "a", [.command, .control]), run("Move to Trash", "#"), run("Star or Remove Star", "s", "l", [.command, .shift]),
                run("Mark as Read or Unread", "u", "u", [.command, .shift]), run("Change Category…", "v"),
            ]),
            ("Window", [system("Minimize", "performMiniaturize:", "m"), system("Zoom", "performZoom:"), line(), window, line(), system("Bring All to Front", "arrangeInFront:")]),
        ]

        let bar = NSMenu()
        for (title, items) in menus {
            let holder = NSMenuItem(), menu = NSMenu(title: title)
            menu.items = items
            holder.submenu = menu
            bar.addItem(holder)
            if title == "Window" { NSApp.windowsMenu = menu }
        }
        return bar
    }
}
