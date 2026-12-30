const axios = require('axios');
const fs = require('fs');
const config = require('./config');

class IPFSClient {
  constructor(apiUrl = config.hotnode.ipfs_api) {
    this.apiUrl = apiUrl;
    this.timeout = 30000; // 30 seconds default

    // Used only for calls that hold kubo's GC lock - see repoGC().
    this.directApiUrl = config.hotnode.ipfs_api_direct;
  }

  /**
   * Check if IPFS daemon is running
   */
  async isRunning() {
    try {
      await axios.post(`${this.apiUrl}/api/v0/id`, null, {
        timeout: 5000
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Get IPFS node ID and information
   */
  async id() {
    try {
      const response = await axios.post(`${this.apiUrl}/api/v0/id`, null, {
        timeout: this.timeout
      });
      return response.data;
    } catch (error) {
      throw new Error(`IPFS id failed: ${error.message}`);
    }
  }

  /**
   * Get object size from IPFS
   */
  async objectStat(cid) {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/object/stat`,
        null,
        {
          params: { arg: cid },
          timeout: this.timeout
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS object stat failed for ${cid}: ${error.message}`);
    }
  }

  /**
   * Get DAG statistics. dag/stat works for every CID type; newer kubo
   * removed object/stat. kubo may stream progress lines before the
   * summary, so the last line that carries TotalSize is the answer.
   */
  async dagStat(cid) {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/dag/stat`,
        null,
        {
          params: { arg: cid, progress: false },
          timeout: this.timeout,
          responseType: 'text'
        }
      );
      const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      for (const line of text.trim().split('\n').reverse()) {
        try {
          const obj = JSON.parse(line);
          if (obj.TotalSize !== undefined) return { Size: obj.TotalSize, NumBlocks: obj.UniqueBlocks };
        } catch (e) {
          // not a JSON line
        }
      }
      return {};
    } catch (error) {
      throw new Error(`IPFS dag stat failed for ${cid}: ${error.message}`);
    }
  }

  /**
   * Get cumulative size of a CID (including all children): dag/stat first,
   * object/stat for kubo versions without dag/stat.
   */
  async getCIDSize(cid) {
    let dagError = null;
    try {
      const stat = await this.dagStat(cid);
      if (stat.Size) return stat.Size;
    } catch (error) {
      dagError = error;
    }
    try {
      const stat = await this.objectStat(cid);
      return stat.CumulativeSize || stat.BlockSize || 0;
    } catch (error) {
      console.error(`Failed to get size for CID ${cid}:`, dagError ? `${dagError.message}; ${error.message}` : error.message);
      return 0;
    }
  }

  /**
   * List all pins or check specific pin
   */
  async pinLs(cid = null, type = 'recursive') {
    try {
      let url = `${this.apiUrl}/api/v0/pin/ls`;
      if (cid) {
        url += `?arg=${cid}`;
      } else {
        url += `?type=${type}`;
      }

      const response = await axios.post(
        url,
        null,
        {
          timeout: this.timeout
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS pin ls failed: ${error.message}`);
    }
  }

  /**
   * Check if a CID is pinned
   */
  async isPinned(cid) {
    try {
      const result = await this.pinLs(cid);
      return result.Keys && result.Keys[cid] ? true : false;
    } catch (error) {
      return false;
    }
  }

  /**
   * Quick check if CID is resolvable (exists on network)
   * Uses a short timeout to fail fast on unavailable content
   * @param {string} cid - The CID to check
   * @returns {Promise<boolean>} True if CID is resolvable
   */
  async canResolve(cid) {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/dag/resolve`,
        null,
        {
          params: { arg: cid },
          timeout: 10000 // 10 second timeout
        }
      );
      return response.data && response.data.Cid;
    } catch (error) {
      return false;
    }
  }

  /**
   * Pin a CID recursively
   * @param {string} cid - The CID to pin
   * @param {boolean} recursive - Whether to pin recursively
   * @param {number} timeout - Optional custom timeout in ms (default: 300000 = 5 minutes)
   */
  async pinAdd(cid, recursive = true, timeout = 300000) {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/pin/add`,
        null,
        {
          params: {
            arg: cid,
            recursive: recursive
          },
          timeout: timeout
        }
      );
      return response.data;
    } catch (error) {
      if (error.code === 'ECONNABORTED') {
        throw new Error(`Timeout: CID ${cid} could not be fetched from the network within ${timeout/1000} seconds. The content may not exist or is unreachable.`);
      }
      throw new Error(`IPFS pin add failed for ${cid}: ${error.message}`);
    }
  }

  /**
   * Unpin a CID
   */
  async pinRm(cid, recursive = true) {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/pin/rm`,
        null,
        {
          params: {
            arg: cid,
            recursive: recursive
          },
          // pin/rm holds the GC lock. Abandoning it mid-flight leaks that
          // lock, so do not hang up on a call that is still running.
          timeout: config.cleanup.pin_rm_timeout_ms
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS pin rm failed for ${cid}: ${error.message}`);
    }
  }

  /**
   * Run garbage collection
   */
  async repoGC() {
    // The previous 240s bound was chosen to fire just under nginx's 300s
    // proxy_read_timeout so the error would be attributable. That was the
    // wrong trade: bounding the *wait* does nothing to stop the GC, and
    // hanging up on a running GC is what wedges this node.
    //
    // kubo 0.27 serialises all blockstore mutation behind one process-wide
    // GC lock and does not abort the handler when the client disconnects.
    // So an abandoned repo/gc keeps the exclusive lock forever: reads stay
    // fast while every add/pin/block write blocks, until the daemon is
    // restarted. That is exactly what happened on 6 Oct 2026 - a 499 on
    // repo/gc at 02:04:01 stopped ingestion for the next eight days.
    //
    // So: talk to kubo directly (no proxy that can hang up on us) and allow
    // the full configured budget. A real GC here runs 6-25s; the timeout is
    // a backstop against a genuinely stuck daemon, not a routine bound.
    // If it ever does fire, the daemon is wedged and needs a restart -
    // ipfs-watchdog.sh detects that and handles it.
    const timeoutMs = Math.max(1, config.cleanup.gc_timeout_minutes) * 60 * 1000;

    try {
      const response = await axios.post(
        `${this.directApiUrl}/api/v0/repo/gc`,
        null,
        {
          timeout: timeoutMs
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS repo gc failed: ${error.message}`);
    }
  }

  /**
   * Get repository statistics
   */
  async repoStat() {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/repo/stat`,
        null,
        {
          timeout: this.timeout
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS repo stat failed: ${error.message}`);
    }
  }

  /**
   * Get bandwidth statistics
   */
  async statsBW() {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/stats/bw`,
        null,
        {
          timeout: this.timeout
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS stats bw failed: ${error.message}`);
    }
  }

  /**
   * Get repository version
   */
  async version() {
    try {
      const response = await axios.post(
        `${this.apiUrl}/api/v0/version`,
        null,
        {
          timeout: this.timeout
        }
      );
      return response.data;
    } catch (error) {
      throw new Error(`IPFS version failed: ${error.message}`);
    }
  }
}

// Singleton instance
let instance = null;

function getIPFSClient(apiUrl) {
  if (!instance) {
    instance = new IPFSClient(apiUrl);
  }
  return instance;
}

module.exports = { IPFSClient, getIPFSClient };
