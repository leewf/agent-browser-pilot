/**
 * Agent tab group management.
 *
 * Creates and manages a Chrome tab group labeled "ai agent"
 * to visually organize agent-controlled tabs.
 *
 * All addTab calls are serialized via a promise queue to prevent
 * concurrent calls from each creating separate tab groups.
 *
 * On reconnect, the manager attempts to find and reuse an existing
 * "ai agent" group (或旧版标题) rather than creating a duplicate.
 */

import { createLogger } from '../../logger.js'

const log = createLogger('group')

/** 当前版本标签组显示标题（用户要求小写） */
export const TAB_GROUP_TITLE = 'AI Pilot'

/** 旧版本标题，用于回收已有分组与解散时查找 */
const TAB_GROUP_LEGACY_TITLES = ['ai Agent', 'Accio Agent']

const TAB_GROUP_COLOR = 'blue'

export class AgentGroupManager {
  /** @type {number|null} */
  #groupId = null
  /** @type {Promise<void>} serialization queue */
  #queue = Promise.resolve()

  get groupId() { return this.#groupId }

  reset() { this.#groupId = null }

  /**
   * 按当前标题、再按旧标题查找已有分组 ID。
   * @param {number|null} [hintId] — 优先校验的缓存 groupId
   * @returns {Promise<number|null>}
   */
  async #findExistingGroupId(hintId = null) {
    if (hintId != null) {
      try {
        await chrome.tabGroups.get(hintId)
        return hintId
      } catch {
        /*缓存失效，继续按标题查找 */
      }
    }
    const titles = [TAB_GROUP_TITLE, ...TAB_GROUP_LEGACY_TITLES]
    for (const title of titles) {
      try {
        const groups = await chrome.tabGroups.query({ title })
        if (groups.length > 0) return groups[0].id
      } catch {
        // chrome.tabGroups.query 不可用或无匹配
      }
    }
    return null
  }

  async addTab(tabId) {
    const done = this.#queue.then(() => this.#doAddTab(tabId))
    this.#queue = done.catch(() => {})
    return done
  }

  async removeTab(tabId) {
    const done = this.#queue.then(() => this.#doRemoveTab(tabId))
    this.#queue = done.catch(() => {})
    return done
  }

  async #doAddTab(tabId) {
    try {
      if (this.#groupId !== null) {
        try {
          await chrome.tabGroups.get(this.#groupId)
        } catch {
          this.#groupId = null
        }
      }

      if (this.#groupId === null) {
        const recovered = await this.#findExistingGroupId(null)
        if (recovered != null) {
          this.#groupId = recovered
          log.info('recovered existing group:', this.#groupId)
        }
      }

      const groupId = await chrome.tabs.group({
        tabIds: [tabId],
        ...(this.#groupId !== null ? { groupId: this.#groupId } : {}),
      })

      if (this.#groupId === null || this.#groupId !== groupId) {
        this.#groupId = groupId
      }
      await chrome.tabGroups.update(groupId, {
        title: TAB_GROUP_TITLE,
        color: TAB_GROUP_COLOR,
        collapsed: false,
      })
    } catch (err) {
      log.warn('addTab: failed for tab', tabId, err)
    }
  }

  async #doRemoveTab(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!tab || tab.groupId == null || tab.groupId < 0) return
      const agentGroupId = await this.#findExistingGroupId(this.#groupId)
      if (agentGroupId == null || tab.groupId !== agentGroupId) return
      await chrome.tabs.ungroup([tabId])
      log.debug('removeTab:', tabId, 'from group', agentGroupId)
    } catch (err) {
      log.warn('removeTab: failed for tab', tabId, err)
    }
  }

  /**
   * Dissolve the tab group: close agent-created tabs, ungroup the rest.
   *
   * @param {Set<number>} [agentTabIds] — tab IDs created by the agent.
   *   These will be closed (chrome.tabs.remove). Tabs NOT in this set
   *   are assumed to be user-owned and will only be ungrouped.
   *   If omitted, all tabs in the group are ungrouped without closing.
   *
   * Falls back to finding the group by title because clearAll() may have
   * already reset #groupId to null before this method is called.
   */
  async dissolve(agentTabIds) {
    const cached = this.#groupId
    this.#groupId = null
    log.info('dissolve: start, cached groupId =', cached, 'agentTabIds count =', agentTabIds?.size ?? 0)

    const gid = await this.#findExistingGroupId(cached)

    if (gid === null) {
      log.info('dissolve: no group found, skipping')
      return
    }

    try {
      const tabs = await chrome.tabs.query({ groupId: gid })
      log.info('dissolve: group', gid, 'has', tabs.length, 'tabs')
      if (tabs.length === 0) {
        log.info('dissolved group:', gid, '(already empty)')
        return
      }

      const allIds = tabs.map((t) => t.id).filter((id) => id != null)
      const toClose = agentTabIds
        ? allIds.filter((id) => agentTabIds.has(id))
        : []
      const toUngroup = agentTabIds
        ? allIds.filter((id) => !agentTabIds.has(id))
        : allIds

      if (toClose.length > 0) {
        await chrome.tabs.remove(toClose)
        log.info('dissolve: closed', toClose.length, 'agent tabs')
      }
      if (toUngroup.length > 0) {
        await chrome.tabs.ungroup(toUngroup)
        log.info('dissolve: ungrouped', toUngroup.length, 'user tabs')
      }
      log.info('dissolved group:', gid, 'closed', toClose.length, 'ungrouped', toUngroup.length)
    } catch (err) {
      log.warn('dissolve: failed for group', gid, err)
    }
  }
}
