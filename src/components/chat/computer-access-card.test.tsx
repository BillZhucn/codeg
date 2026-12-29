import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import messages from "@/i18n/messages/en.json"
import type { ComputerAccessRequest } from "@/lib/computer/types"
import { resolveComputerAccess } from "@/lib/computer/access-requests"
import { ComputerAccessCard } from "./computer-access-card"

vi.mock("@/lib/computer/access-requests", () => ({
  resolveComputerAccess: vi.fn(),
}))

const request: ComputerAccessRequest = {
  id: "a1",
  connectionId: "c1",
  conversationId: 42,
  folderId: 5,
  folderName: "Design",
  agent: "codex",
  appName: "Notes",
  title: "My draft",
  targetId: "w4",
  wholeApp: false,
  level: "control",
  reason: "Review the [draft](file:///file)",
}
const card = (overrides: Partial<ComputerAccessRequest> = {}) => (
  <NextIntlClientProvider locale="en" messages={messages}>
    <ComputerAccessCard
      key={overrides.id ?? request.id}
      request={{ ...request, ...overrides }}
    />
  </NextIntlClientProvider>
)
const button = (name: string) => screen.getByRole("button", { name })

describe("ComputerAccessCard", () => {
  beforeEach(() => {
    vi.mocked(resolveComputerAccess).mockReset().mockResolvedValue(undefined)
  })
  it("shows the target and plain reason, defaults to session and accepts a downgrade only once", () => {
    render(card())
    expect(screen.getByText("Codex wants to control Notes")).toBeInTheDocument()
    expect(screen.getByText(/My draft/)).toBeInTheDocument()
    expect(screen.getByText("Design · Project #5")).toBeInTheDocument()
    expect(screen.getByText(request.reason)).toBeInTheDocument()
    expect(screen.queryByRole("link")).toBeNull()
    expect(button("This session")).toHaveAttribute("aria-pressed", "true")
    expect(resolveComputerAccess).not.toHaveBeenCalled()
    fireEvent.click(button("Read only"))
    fireEvent.click(button("Read and act"))
    expect(resolveComputerAccess).toHaveBeenCalledTimes(1)
    expect(resolveComputerAccess).toHaveBeenCalledWith({
      id: "a1",
      level: "read",
      audience: "session",
      expiresMinutes: null,
    })
  })
  it("excludes control on a read request and project for chats without a folder", () => {
    render(card({ level: "read", folderId: null }))
    expect(screen.queryByText("This project")).toBeNull()
    expect(screen.queryByText(/Design/)).toBeNull()
    expect(screen.queryByText("Read and act")).toBeNull()
    fireEvent.click(button("Deny"))
    expect(resolveComputerAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a1", level: "none" })
    )
  })
  it("names the whole app scope, warns for project and global, resets on the next request", () => {
    const { rerender } = render(card({ wholeApp: true }))
    expect(screen.getByText(/future windows/)).toBeInTheDocument()
    expect(screen.getByText(/My draft · w4/)).toBeInTheDocument()
    fireEvent.click(button("All sessions"))
    expect(screen.getByText(/Agents in every project/)).toBeInTheDocument()
    fireEvent.click(button("This project"))
    expect(screen.getByText(/in this project/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "15" } })
    fireEvent.click(button("Read and act"))
    expect(resolveComputerAccess).toHaveBeenCalledWith({
      id: "a1",
      level: "control",
      audience: "project",
      expiresMinutes: 15,
    })
    rerender(card({ id: "a2" }))
    expect(button("This session")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByRole("combobox")).toHaveValue("")
    expect(button("Deny")).toBeEnabled()
  })
  it("permits retry after a rejected answer", async () => {
    vi.mocked(resolveComputerAccess).mockRejectedValueOnce(new Error("offline"))
    render(card())
    fireEvent.click(button("Deny"))
    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(button("Deny")).toBeEnabled()
  })
})
